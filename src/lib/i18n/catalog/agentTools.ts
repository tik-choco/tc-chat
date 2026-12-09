// AI agent (MCP) integration strings: AgentToolsSection, AgentPostDialog.
const ja = {
  title: "AI エージェント連携（MCP）",
  enable: "mistl と連携する",
  desc: "mistl につないだ AI エージェントが、開いているルームの情報（名前、チャンネル、接続人数）を確認し、あなたの名前で投稿できるようになります。投稿は毎回確認します。メッセージは読み取れません。",
  status: {
    unpaired: "未ペアリング",
    connecting: "接続中…",
    connected: "mistl に接続済み",
    error: "接続エラー",
  },
  connectedHint: "投稿の依頼が届くと確認画面が開きます。30 秒以内に選んでください。 エージェントからツールが見えないときは、mistl 側で承認待ちになっています。mistl mcp pair-status で ID を確かめ、mistl mcp approve ID --write で承認してください。",
  pairHint: "mistl を動かしている PC で次のコマンドを実行し、表示されたコードを 120 秒以内に入力してください。その後、mistl 側で接続とツールを承認します。",
  code: "ペアリングコード",
  pair: "ペアリング",
  unpair: "ペアリングを解除",
  unpairHint: "同じサイトで動くほかの TC アプリのペアリングも解除されます。",
  error: {
    startup: "連携を開始できませんでした。ページを再読み込みしてください。",
    code: "コードが無効か期限切れの可能性があります。mistl で新しいコードを発行して、もう一度お試しください。",
    connection: "mistl に接続できません。mistl が起動していて、ネットワークにつながっているか確認してください。",
    unpair: "ペアリングを解除できませんでした。ページを再読み込みして、もう一度お試しください。",
  },
  confirmTitle: "AI エージェントがあなたの名前で投稿しようとしています",
  confirmUnavailable: "投稿先のルームが開かれていないか、チャンネルに投稿できません。",
  allow: "投稿する",
  deny: "拒否",
};

const en: typeof ja = {
  title: "AI agent integration (MCP)",
  enable: "Connect to mistl",
  desc: "Lets AI agents connected to mistl see the open room's details (name, channels, number of peers) and post under your name. You approve every post. They can't read messages.",
  status: {
    unpaired: "Not paired",
    connecting: "Connecting…",
    connected: "Connected to mistl",
    error: "Connection error",
  },
  connectedHint: "A confirmation opens when an agent wants to post. Answer within 30 seconds. If the agent can't see the tools, they are waiting for approval in mistl: find the ID with mistl mcp pair-status, then run mistl mcp approve ID --write.",
  pairHint: "Run this command on the computer running mistl and enter the displayed code within 120 seconds. Then approve the connection and tools in mistl.",
  code: "Pairing code",
  pair: "Pair",
  unpair: "Unpair",
  unpairHint: "This also unpairs other TC apps on the same site.",
  error: {
    startup: "Couldn't start the integration. Reload the page.",
    code: "The code may be invalid or expired. Get a new code from mistl and try again.",
    connection: "Can't connect to mistl. Check that mistl is running and that you are online.",
    unpair: "Couldn't unpair. Reload the page and try again.",
  },
  confirmTitle: "An AI agent wants to post under your name",
  confirmUnavailable: "The destination room isn't open, or its channel can't be posted to.",
  allow: "Post",
  deny: "Deny",
};

export const agentTools = { ja, en };
