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
const rooms = new Map();
const roomMemories = new Map(); // ルームコード -> [知識] // ルームコード -> [{name, text, at}]（Worker再起動で消える）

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
    // マルチユーザーチャット
    const presMatch = url.pathname.match(/^\/room\/([^/]+)\/presence$/);
    if (presMatch) {
      const code = decodeURIComponent(presMatch[1]);
      const members = JSON.parse((await env.ROOM_KV.get("pres:" + code)) || "{}");
      if (request.method === "GET") {
        return new Response(JSON.stringify({ members }), {
          headers: { "Content-Type": "application/json", ...corsHeaders() },
        });
      }
      if (request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        const name = String(body.name || "名無し").slice(0, 30);
        members[name] = {
          typing: !!body.typing,
          generating: !!body.generating,
          status: String(body.status || "").slice(0, 200),
          thinking: String(body.thinking || "").slice(-600),
          at: Date.now(),
        };
        await env.ROOM_KV.put("pres:" + code, JSON.stringify(members));
        return new Response(JSON.stringify({ ok: true }), {
          headers: { "Content-Type": "application/json", ...corsHeaders() },
        });
      }
    }
    const memMatch = url.pathname.match(/^\/room\/([^/]+)\/memory$/);
    if (memMatch) {
      const code = decodeURIComponent(memMatch[1]);
      const mem = JSON.parse((await env.ROOM_KV.get("mem:" + code)) || "[]");
      if (request.method === "GET") {
        return new Response(JSON.stringify({ memory: mem }), {
          headers: { "Content-Type": "application/json", ...corsHeaders() },
        });
      }
      if (request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        if (body.add) {
          const v = String(body.add).slice(0, 500);
          if (v && !mem.includes(v)) mem.push(v);
        }
        if (typeof body.remove === "number") mem.splice(body.remove, 1);
        await env.ROOM_KV.put("mem:" + code, JSON.stringify(mem));
        return new Response(JSON.stringify({ ok: true, memory: mem }), {
          headers: { "Content-Type": "application/json", ...corsHeaders() },
        });
      }
    }
    const roomMatch = url.pathname.match(/^\/room\/([^/]+)\/messages$/);
    if (roomMatch) {
      const code = decodeURIComponent(roomMatch[1]);
      const list = JSON.parse((await env.ROOM_KV.get("msg:" + code)) || "[]");
      if (request.method === "GET") {
        return new Response(JSON.stringify({ messages: list.slice(-100) }), {
          headers: { "Content-Type": "application/json", ...corsHeaders() },
        });
      }
      if (request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        const name = String(body.name || "名無し").slice(0, 30);
        const text = String(body.text || "").slice(0, 2000);
        if (text) list.push({ name, text, at: Date.now() });
        if (list.length > 200) list.splice(0, list.length - 200);
        await env.ROOM_KV.put("msg:" + code, JSON.stringify(list));
        return new Response(JSON.stringify({ ok: true }), {
          headers: { "Content-Type": "application/json", ...corsHeaders() },
        });
      }
    }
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
