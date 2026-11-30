"use client";

import { Button } from "@/components/ui/button";

export default function Error({
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <div className="empty">
      <h1 className="t-2xl">此处暂时打不开</h1>
      <p className="t-md">重试一次。刷新页面会回到示例数据。</p>
      <Button type="button" onClick={() => reset()}>
        重试
      </Button>
    </div>
  );
}
