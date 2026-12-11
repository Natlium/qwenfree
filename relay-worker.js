// QwenFree 中継Worker（コネクトパスワード対応）
// ブラウザ -> このWorker -> NVIDIA NIM へ中継し、CORSヘッダーを付けます。
//
// コネクトパスワード方式:
//   Workerのシークレットに以下を設定してください（コードには書きません）。
//     CONNECT_PASSWORD = 好きなパスワード
//     NVIDIA_API_KEY   = NVIDIAのAPIキー
//   利用者がQwenFree設定にコネクトパスワードを入れると、
//   Workerが照合してAPIキーを付けて中継します。キーは利用者に渡りません。
//   パスワードが違う場合は401を返します。
//   コネクトパスワードを送らない場合は、利用者自身のAPIキーをそのまま中継します。

const UPSTREAM = "https://integrate.api.nvidia.com";

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, X-API-Key, X-Connect-Password",
    "Access-Control-Max-Age": "86400",
  };
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }
    const url = new URL(request.url);
    const target = UPSTREAM + url.pathname + url.search;
    const headers = new Headers(request.headers);
    headers.delete("host");

    const connectPassword = headers.get("x-connect-password");
    headers.delete("x-connect-password");
    if (connectPassword) {
      if (!env.CONNECT_PASSWORD || connectPassword !== env.CONNECT_PASSWORD) {
        return new Response(JSON.stringify({ error: "コネクトパスワードが違います" }), {
          status: 401,
          headers: { "Content-Type": "application/json", ...corsHeaders() },
        });
      }
      headers.set("Authorization", "Bearer " + env.NVIDIA_API_KEY);
    }

    const upstream = await fetch(target, {
      method: request.method,
      headers,
      body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
    });
    const responseHeaders = new Headers(upstream.headers);
    for (const [k, v] of Object.entries(corsHeaders())) responseHeaders.set(k, v);
    return new Response(upstream.body, {
      status: upstream.status,
      headers: responseHeaders,
    });
  },
};
