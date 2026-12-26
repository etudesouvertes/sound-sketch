import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import basicSsl from "@vitejs/plugin-basic-ssl";
import { defineConfig, type Plugin } from "vite";
import { OGP_PAGES, SITE_URL } from "./src/pages.ts";

const page = (file: string) => fileURLToPath(new URL(file, import.meta.url));

// Cloudflare Web Analytics（Cookie を使わないアクセス計測）。開発中の閲覧を数えないよう、本番用ビルドにだけ入れる
const CLOUDFLARE_BEACON_TOKEN = "e10f97cdff534db986140a33b408f500";

function cloudflareAnalytics(): Plugin {
  return {
    name: "cloudflare-web-analytics",
    apply: "build",
    transformIndexHtml: () => [
      {
        tag: "script",
        attrs: {
          type: "module",
          src: "https://static.cloudflareinsights.com/beacon.min.js",
          "data-cf-beacon": JSON.stringify({ token: CLOUDFLARE_BEACON_TOKEN }),
        },
        injectTo: "body",
      },
    ],
  };
}

// <!-- unpublished --> 〜 <!-- /unpublished --> で囲んだ部分（公開前の作品へのリンクなど）を、本番用ビルドから外す。開発サーバーでは見える
function stripUnpublished(): Plugin {
  return {
    name: "strip-unpublished",
    apply: "build",
    transformIndexHtml: (html) => html.replace(/[ \t]*<!-- unpublished -->[\s\S]*?<!-- \/unpublished -->\n?/g, ""),
  };
}

// ページの HTML の <!-- include: 名前 --> を、src/partials/名前.html の中身に置き換える（その行の字下げをそろえる）。
// 設定パネルの天気・変化・スケールなど、いくつものページで同じ部品を 1 か所に書くため。開発サーバーでもビルドでも働き、
// 部品を書き換えると開発サーバーのページを読み直す
const PARTIALS_DIR = fileURLToPath(new URL("./src/partials/", import.meta.url));

function includePartials(): Plugin {
  return {
    name: "include-partials",
    transformIndexHtml: {
      order: "pre",
      handler: (html, ctx) =>
        html.replace(/^([ \t]*)<!-- include: ([\w-]+) -->$/gm, (_line, indent: string, name: string) => {
          const file = `${PARTIALS_DIR}${name}.html`;
          if (!existsSync(file)) throw new Error(`${ctx.filename}: no partial src/partials/${name}.html`);
          return readFileSync(file, "utf8")
            .replace(/\n$/, "")
            .split("\n")
            .map((line) => (line ? indent + line : line))
            .join("\n");
        }),
    },
    configureServer(server) {
      server.watcher.add(PARTIALS_DIR);
      server.watcher.on("change", (file) => {
        if (file.startsWith(PARTIALS_DIR)) server.ws.send({ type: "full-reload" });
      });
    },
  };
}

// 検索結果に出る説明（description）と、SNS でリンクを貼ったときのカード（OGP）。文は src/pages.ts から取る。
// 画像は public/og.png、URL は公開先の絶対 URL にする
function ogp(): Plugin {
  return {
    name: "ogp",
    apply: "build",
    transformIndexHtml: (_html, ctx) => {
      const file = ctx.filename.split("/").pop() ?? "";
      const page = OGP_PAGES[file];
      if (!page) return [];
      const url = file === "index.html" ? SITE_URL : SITE_URL + file;
      const meta = (attr: "property" | "name", key: string, content: string) => ({
        tag: "meta",
        attrs: { [attr]: key, content },
        injectTo: "head" as const,
      });
      return [
        meta("name", "description", page.description),
        meta("property", "og:type", "website"),
        meta("property", "og:site_name", "sound-sketch"),
        meta("property", "og:title", page.title),
        meta("property", "og:description", page.description),
        meta("property", "og:url", url),
        // 画像を差し替えたら v を上げる（X などが古い画像を覚えているため）
        meta("property", "og:image", SITE_URL + "og.png?v=2"),
        meta("property", "og:image:width", "1200"),
        meta("property", "og:image:height", "630"),
        meta("property", "og:image:alt", "sound-sketch — Études ouvertes"),
        meta("name", "twitter:card", "summary_large_image"),
      ];
    },
  };
}

// 開発サーバーで AudioWorklet（*-processor.ts）を読めるようにする。Tone.js が使う standardized-audio-context は、
// worklet のファイルを取ってきて関数でくるんでから登録する。くるむ前に外へ出せるのは、ファイルの先頭に並んだ import 文だけで、
// export は扱えない。Vite 8 の開発サーバーは、worklet の import 文のあいだにコメントを残し、最後に export {} を付けるので、
// import 文を先頭にまとめ、export {} を外す。本番用のビルドでは worklet は 1 つの関数にまとまり、import も export もないので要らない
function workletModulesForDev(): Plugin {
  return {
    name: "worklet-modules-for-dev",
    apply: "serve",
    enforce: "post",
    transform(code, id) {
      if (!/-processor\.ts\?.*worker_file/.test(id)) return;
      const imports: string[] = [];
      const body: string[] = [];
      for (const line of code.replace(/^import\s+("[^"]*"|'[^']*')\s*\n\s*;/gm, "import $1;").split("\n")) {
        if (/^import\s.*["'];?\s*$/.test(line)) imports.push(line);
        else if (!/^export\s*\{\s*\};?\s*$/.test(line)) body.push(line);
      }
      return { code: [...imports, ...body].join("\n"), map: null };
    },
  };
}

export default defineConfig(({ command }) => ({
  // GitHub Pages では https://etudesouvertes.github.io/sound-sketch/ で公開する
  base: command === "build" ? "/sound-sketch/" : "/",
  // 開発サーバーは https にする（自己署名の証明書）。AudioWorklet・マイク・端末の傾きなどは、安全な接続でしか使えないため、
  // LAN の URL でスマホから開いても使えるようにする。はじめて開くときは、ブラウザの警告を進める
  plugins: [
    includePartials(),
    cloudflareAnalytics(),
    stripUnpublished(),
    ogp(),
    workletModulesForDev(),
    basicSsl({ name: "sound-sketch-dev", domains: ["localhost", ...(process.env.LAN_HOST ? [process.env.LAN_HOST] : [])] }),
  ],
  // QR コード（src/qr.ts）: 開発サーバーを localhost で開いたときに、スマホで開ける LAN のアドレスにする。
  // アドレスは .env の LAN_HOST から compose.yaml 経由で渡す。本番のビルドでは使わない
  define: {
    __LAN_HOST__: JSON.stringify(command === "serve" ? (process.env.LAN_HOST ?? "") : ""),
  },
  server: {
    host: "0.0.0.0",
    port: 5173,
    strictPort: true,
  },
  build: {
    rollupOptions: {
      // Keyboard（keyboard.html）は公開しない。開発サーバーでは開ける
      input: {
        main: page("./index.html"),
        ripples: page("./ripples.html"),
        phase: page("./phase.html"),
        loops: page("./loops.html"),
        tape: page("./tape.html"),
        radio: page("./radio.html"),
        sonata: page("./sonata.html"),
        duo: page("./duo.html"),
      },
    },
  },
}));
