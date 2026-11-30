import Link from "next/link";
import { PROJECT } from "@/lib/ui-terms";

export default function NotFound() {
  return (
    <div className="empty">
      <h1 className="t-2xl">此页不存</h1>
      <p className="t-md">没有这一页。</p>
      <Link href="/projects">回{PROJECT}列表</Link>
    </div>
  );
}
