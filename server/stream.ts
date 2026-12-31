// DengarLah Private Audio Stream Server (Deno)
// Serves your local MP3 folder with HTTP 206 Partial Content (Byte-Range) + CORS
// so iOS Safari, Android Chrome, and Desktop browsers can seek & play in the background.
//
// Usage:
//   deno run --allow-net --allow-read server/stream.ts --dir "C:\Users\USER\Desktop\MusicsMuhd" --port 8787

const args = Deno.args;
function getArg(flag: string, fallback: string): string {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}

const MUSIC_DIR = getArg("--dir", "C:\\Users\\USER\\Desktop\\MusicsMuhd");
const PORT = Number(getArg("--port", "8787"));
const TOKEN = getArg("--token", "");

const MIME: Record<string, string> = {
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".opus": "audio/opus",
  ".wav": "audio/wav",
  ".flac": "audio/flac",
};

function corsHeaders(extra: Record<string, string> = {}): Headers {
  return new Headers({
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    "Access-Control-Allow-Headers": "Range, Content-Type",
    "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges",
    "Accept-Ranges": "bytes",
    ...extra,
  });
}

console.log(`DengarLah Audio Server serving: ${MUSIC_DIR}`);
console.log(`Listening on http://0.0.0.0:${PORT}${TOKEN ? " (token auth enabled)" : ""}`);

Deno.serve({ hostname: "0.0.0.0", port: PORT }, async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }

  const url = new URL(req.url);
  if (TOKEN && url.searchParams.get("token") !== TOKEN) {
    return new Response("Unauthorized", { status: 401, headers: corsHeaders() });
  }

  const rawPath = decodeURIComponent(url.pathname).replace(/^\/+/, "");
  if (!rawPath || rawPath === "health") {
    return new Response(JSON.stringify({ ok: true, dir: MUSIC_DIR }), {
      headers: corsHeaders({ "Content-Type": "application/json" }),
    });
  }

  // Prevent directory traversal
  if (rawPath.includes("..") || rawPath.includes("/") || rawPath.includes("\\")) {
    return new Response("Forbidden", { status: 403, headers: corsHeaders() });
  }

  const fullPath = `${MUSIC_DIR}\\${rawPath}`;
  let stat: Deno.FileInfo;
  try {
    stat = await Deno.stat(fullPath);
    if (!stat.isFile) return new Response("Not Found", { status: 404, headers: corsHeaders() });
  } catch {
    return new Response("Not Found", { status: 404, headers: corsHeaders() });
  }

  const ext = rawPath.slice(rawPath.lastIndexOf(".")).toLowerCase();
  const contentType = MIME[ext] || "application/octet-stream";
  const fileSize = stat.size;
  const rangeHeader = req.headers.get("range");

  if (req.method === "HEAD") {
    return new Response(null, {
      status: 200,
      headers: corsHeaders({
        "Content-Type": contentType,
        "Content-Length": String(fileSize),
      }),
    });
  }

  if (rangeHeader) {
    const match = /bytes=(\d*)-(\d*)/.exec(rangeHeader);
    if (!match) {
      return new Response("Invalid Range", { status: 416, headers: corsHeaders() });
    }
    const start = match[1] ? parseInt(match[1], 10) : 0;
    const end = match[2] ? Math.min(parseInt(match[2], 10), fileSize - 1) : fileSize - 1;
    if (start > end || start >= fileSize) {
      return new Response("Range Not Satisfiable", {
        status: 416,
        headers: corsHeaders({ "Content-Range": `bytes */${fileSize}` }),
      });
    }

    const chunkSize = end - start + 1;
    const file = await Deno.open(fullPath, { read: true });
    await file.seek(start, Deno.SeekMode.Start);

    const stream = new ReadableStream({
      async pull(controller) {
        const remaining = chunkSize - bytesSent;
        if (remaining <= 0) {
          file.close();
          controller.close();
          return;
        }
        const buf = new Uint8Array(Math.min(65536, remaining));
        const n = await file.read(buf);
        if (n === null) {
          file.close();
          controller.close();
          return;
        }
        bytesSent += n;
        controller.enqueue(buf.subarray(0, n));
      },
      cancel() {
        try { file.close(); } catch {}
      },
    });
    let bytesSent = 0;

    return new Response(stream, {
      status: 206,
      headers: corsHeaders({
        "Content-Type": contentType,
        "Content-Length": String(chunkSize),
        "Content-Range": `bytes ${start}-${end}/${fileSize}`,
        "Cache-Control": "public, max-age=86400",
      }),
    });
  }

  const file = await Deno.open(fullPath, { read: true });
  return new Response(file.readable, {
    status: 200,
    headers: corsHeaders({
      "Content-Type": contentType,
      "Content-Length": String(fileSize),
      "Cache-Control": "public, max-age=86400",
    }),
  });
});
