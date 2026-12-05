"use client";

import Link from "next/link";
import { useSyncExternalStore } from "react";
import { useOptionalConsole } from "@/lib/console-store";
import { agentKeyLine, type KeySource } from "@/lib/key-status-copy";
import { subscribeUserKeys, userKeyToken } from "@/lib/user-keys";

export function useKeySource(provider: string): KeySource {
  const consoleCtx = useOptionalConsole();
  const token = useSyncExternalStore(subscribeUserKeys, () => userKeyToken(provider), () => "absent");
  if (consoleCtx?.localKeyTails?.[provider]?.present) return "user";
  return token === "absent" ? "shared" : "user";
}

export function KeyFailureNote({
  model,
  className = "t-sm",
}: {
  model: Parameters<typeof agentKeyLine>[0];
  className?: string;
}) {
  const source = useKeySource(model?.provider ?? "");
  const line = agentKeyLine(model, source);
  if (!line) return null;
  return (
    <p className={className}>
      {line.line}
      {line.showLink ? (
        <>
          {" "}
          <Link href={`/settings/connections#key-${line.provider}`} data-testid="key-goto-connections">
            去通联
          </Link>
        </>
      ) : null}
    </p>
  );
}
