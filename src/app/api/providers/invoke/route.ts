import { abortableSleep, handleInvoke, logSafe } from "@/lib/providers/server/secrets";

export async function POST(request: Request) {
  return handleInvoke(request, process.env, fetch, abortableSleep, logSafe);
}
