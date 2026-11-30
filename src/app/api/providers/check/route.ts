import { handleCheck, logSafe } from "@/lib/providers/server/secrets";

export async function POST(request: Request) {
  return handleCheck(request, process.env, fetch, logSafe);
}
