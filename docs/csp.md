# Content Security Policy（CSP）

GitHub Pages ではレスポンスヘッダーを設定できないため、`vite-csp.ts` がビルド時に `<meta http-equiv="Content-Security-Policy">` を生成します。Vite の HTML 後処理でインラインスクリプトの SHA-256 を計算し、`<meta charset>` の直後にポリシーを挿入します。開発サーバーには適用しません。

| ディレクティブ | 設定と理由 |
| --- | --- |
| `script-src` | `'self'` は同一オリジンの JS、`'wasm-unsafe-eval'` は mistlib と MCP の Noise WASM の初期化、`'sha256-…'` は初回描画前にテーマを適用するインラインスクリプトに必要です。 |
| `object-src` | `<object>` や `<embed>` を使わないため `'none'`。 |
| `base-uri` | `<base>` を使わないため `'none'`。 |
| `worker-src` | `'self'` は `sw.js` の登録、`blob:` は mistlib のストレージ用ハッシュワーカーに必要です。 |

接続先やメディアの配信元は利用状況によって異なるため、接続・画像・スタイル・フレームを対象とするディレクティブや `default-src` は設定していません。Agent Tools の入力スキーマは `vite-agent-schemas.ts` で事前コンパイルし、ブラウザーでの Ajv の `new Function` を不要にしています。

## 確認方法

`VITE_BASE_PATH=/tc-chat/ npx vite build --outDir "$TMPDIR/csp-dist"` でビルドし、同じ `VITE_BASE_PATH` と `--outDir` を指定して `npx vite preview` で開きます。ブラウザーの開発者ツールでコンソールを確認します。操作中の違反は `securitypolicyviolation` イベントの `effectiveDirective` と `blockedURI` でも確認できます。Service Worker の状態は Application パネルに表示されます。

ローカルのヘッドレス Chromium で、初回描画前のテーマ適用、両 WASM の初期化、マイメモの添付ファイルを処理する blob ワーカー、Service Worker の有効化、Agent Tools の起動を確認しました。これらの操作で CSP 違反は 0 件でした。実リレーへの接続、mistl とのペアリング完了とツール実行、通話・画面共有、オフライン再読み込み、他のブラウザーと実デプロイ先での動作は未確認です。
