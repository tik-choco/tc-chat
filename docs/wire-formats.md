# P2P メッセージの形式

tc-chat が部屋に流す JSON の一覧と、署名・部屋の確認方法。
「部屋の欄」は、メッセージの中にどの部屋宛てかが書かれているかを示す。

## 署名付き

| type | 部屋の欄 | 部屋が違うとき | 欄がないとき | 保存・再配布 |
| --- | --- | --- | --- | --- |
| `tc-chat:post`、`reaction`、`post-edit`、`post-delete`（v1） | `roomId` | 捨てる | 受け取る（「部屋の確認なし」） | する |
| 同じ 4 種（v2） | `collection` | 捨てる | 不正として捨てる | する |
| `tc-chat:escrow-config` | `roomId` | 捨てる | 捨てる | する |
| `tc-chat:channel` | `roomId` | 捨てる | 捨てる | 各参加者が保持し、再送する |
| `tc-chat:room-meta` | `roomId` | 捨てる | 受け取る | 各参加者が自分の署名で再送する |
| `tc-chat:profile` | なし（どの部屋でも同じ内容） | - | - | しない |
| `tc-chat:friend-request`、`friend-response`、`friend-cancel` | なし（宛先は `toDid`） | - | - | しない |

v1 の `roomId` は途中から付けたもの。それより前の投稿と、mistl の bot の投稿には無い。
欄のない投稿も読めるが、認証バッジを別のアイコンにして「部屋の確認なし」と説明を付け、`PostNode.roomUnverified` に記録する。
この記録ができる前に保存した投稿は、手元に残る署名付きの原本で判定する。原本がなければ「部屋の確認なし」とする。

## 署名なし

表示の補助だけに使い、権限の判断には使わない。

| type | 部屋の欄 |
| --- | --- |
| `tc-chat:history-request`、`voice-state` | `roomId`（届いた部屋と照合） |
| `tc-chat:presence`、`typing`、`media-tracks`、`camera-stopped`、`screen-share-stopped` | なし |

## 過去の投稿の取り寄せ

部屋の投稿は、参加者の端末と部屋の分散保管庫にある。どちらにも届かなければ、過去の投稿は表示できない。

- 入室時に `tc-chat:history-request` を全員へ 1 回送る。どこからも返事がないうちに後から接続した相手には、1 回ずつ送る。
- 要求より前の日時の投稿が届くか、投稿の入った保管庫から復元できたら「取得済み」とする。
- 接続中の相手が 10 秒たっても何も返さなければ、その相手には過去の投稿がないとみなす。応答に終わりの印はない。
- 相手がいなければ「取得できません」と出す。投稿のない保管庫は、過去の投稿がないことの根拠にしない。

判定は `src/hooks/useHistorySync.ts` と `src/lib/roomHistory.ts`。表示にだけ使う。

## 投稿の v2（Signed Envelope v2 の record）

署名・正規 JSON・検証の順序は protocol リポジトリの `signed-envelope-v2.md` に従い、
実装は `@tik-choco/mistseed/envelope` を使う。対応付けは `src/lib/postEnvelope.ts`。

| envelope | 値 |
| --- | --- |
| `type` | v1 と同じ 4 種 |
| `collection` | `tc-chat:room:<部屋 ID>` |
| `recordId` | v1 の `id` |
| `rev` / `op` | 常に `1` / `put`。編集と削除も、対象を `targetId` で指す別の record にする |
| `ts` | v1 の `timestamp` |
| `body` | 残りの項目（`surface`、`parentId`、`fromName`、`kind`、`cid`、`enc`、`targetId`、`emoji`、`op` など） |

- `body` に `type`、`id`、`roomId`、`fromId`、`timestamp`、`signature` を入れたものは不正とする。
- 受信時は `collection` の部屋と、実際に届いた部屋を比べる。現在時刻より 5 分を超えて先のものは捨てる。
- 保存・再配布・分散保管庫には、署名された envelope をそのまま使う。
- `v: 2` のものを v1 の規則で検証し直さない。
- 委譲が付いていれば検証し、無効なら捨てる。投稿者として扱うのは `fromId`（署名した鍵）で、`personId` は使わない。

### 発行の切り替え

受信は常に v1 と v2 の両方に対応する。発行は既定で v1。`VITE_POST_ENVELOPE_V2=1` でビルドすると v2 になる。

次がそろうまでは有効にしない。

- mistl の chat relay が v2 を検証・保存・再配布できる。未対応の relay は v2 を捨てるので、不在だった人に届かない。
- v2 を読める tc-chat が公開され、開いたままの古いタブが入れ替わっている。古い版では v2 の投稿が表示されず、
  v2 を含む分散保管庫のデータも復元できない。

## v1 の署名対象の文字列

キーを UTF-16 のコード単位順に並べた JSON（`src/lib/wireSign.ts`）。利用者のロケールには依存しない。
以前は `localeCompare` で並べていたが、今あるキーでは日本語・英語の環境で順序が変わらないため、それらの環境で作った署名は
そのまま検証できる。キーを足すときは `src/lib/wireSign.test.ts` の一覧にも加える。
