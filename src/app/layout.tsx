import type { Metadata } from "next";
import type { ReactNode } from "react";
import { connection } from "next/server";
import { ConsoleShell } from "@/components/shell/console-shell";
import { ConsoleProvider } from "@/lib/console-store";
import { BRAND } from "@/lib/ui-terms";
import "./globals.css";

export const instant = false;

export const metadata: Metadata = {
  title: {
    default: BRAND,
    template: `%s · ${BRAND}`,
  },
  description: "多门人议事堂：差事、议事与批阅。",
};

export default async function RootLayout({ children }: { children: ReactNode }) {
  await connection();
  return (
    <html lang="zh-CN" className="h-full antialiased">
      <body className="min-h-full">
        <ConsoleProvider>
          <ConsoleShell>{children}</ConsoleShell>
        </ConsoleProvider>
      </body>
    </html>
  );
}
