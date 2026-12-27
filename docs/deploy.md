# 公開の流れと mistlib の検査

`.github/workflows/deploy.yml` は、main への push、毎日の定期実行、手動実行で動く。

1. `npm ci --strict-peer-deps` で、lockfile に固定した版だけを入れる。公開時に新しい mistlib や mistlib-web へ入れ替えることはない。
2. `npm ls` と `scripts/check-mistlib-pair.mjs` で、mistlib と mistlib-web が 1 つずつ入り、lockfile と同じ版であることを確かめる。重複や版の違いがあれば失敗する。
3. `npm run test`、`npm run build` を順に実行する。
4. すべて成功したときだけ、別ジョブの `deploy` が GitHub Pages に公開する。

途中で失敗すると `deploy` は実行されず、前に公開した版が残る。

共有 DID の保存方式を変えるときは、main に反映する前に [shared-did-release.md](shared-did-release.md) の条件を確かめる。

## mistlib を更新する

package.json と package-lock.json の版を変更し、通常の変更と同じように検査して反映する。
mistlib-web と mistseed は対応する mistlib の版を完全固定しているので、3 つの版をそろえて上げる。
一部だけを上げると、`npm ci` が失敗するか、エンジンが 2 つ入って上の手順 2 で止まる。

## 公開した版の mistlib を調べる

```sh
curl https://tik-choco.github.io/tc-chat/build-info.json
```

`mistlib`、`mistlibWeb`、`commit`、`runId`（Actions の実行番号）、`builtAt` が入っている。
ブラウザーで開くと、Service Worker が保存した古い内容が出ることがある。
公開に失敗した回で使った版は、手順 2 まで通っていれば Actions の実行結果の Summary で分かる。

## 失敗したら止まることを試す

Actions の「Deploy to GitHub Pages」を手動実行し、`break_mistlib` を有効にする。
入れた mistlib-web を故意に壊してからテストする。`Test` が失敗し、`deploy` がスキップされれば正常。
テストが壊れた版を見逃した場合も、次の手順で必ず失敗するので公開されない。

## テストで検出できない範囲

テストは happy-dom で動き、mistlib の定数などは本物を読み込むが、ノードの処理はモックに置き換えている。
2026-12-22 に mistlib 0.8.0-beta.6 と mistlib-web 0.3.1-beta.7 を故意に壊して確かめた結果:

| 壊し方 | テスト | ビルド |
|---|---|---|
| mistlib-web の読み込み時に例外 | 失敗（検出） | 未実行 |
| mistlib の JS の読み込み時に例外 | 失敗（検出） | 成功 |
| WASM ファイルを途中で切る | 成功（見逃し） | 成功（見逃し） |
| `init`、`joinRoomAsync`、`sendMessage` が呼び出し時に例外 | 成功（見逃し） | 成功（見逃し） |

使っている関数や型がなくなった場合は、ビルドの型検査で止まる。次は確認されないので、公開後に実機で見る必要がある。

- WASM の読み込みと初期化
- 実際の P2P 接続、再接続、メッセージの送受信
- 通話と画面共有の音声、映像
- ブラウザーの保存領域（OPFS）の読み書きと、古い版で保存したデータの読み込み
- 古い版の mistlib を使う相手や、ほかのアプリとの通信
- ブラウザーごとの差、性能、メモリーの使用量
