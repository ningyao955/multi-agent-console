import { handleCredentials, logSafe } from "@/lib/providers/server/secrets";

export async function GET(request: Request) {
  return handleCredentials(request, process.env, logSafe);
}
