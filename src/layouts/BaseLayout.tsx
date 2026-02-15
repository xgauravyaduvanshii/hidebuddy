import React from "react";
import MenuBar from "@/components/MenuBar";
import { DraftRecoveryManager } from "@/core/drafts/DraftRecoveryManager";
import { AutoSaveManager } from "@/core/drafts/AutoSaveManager";

export default function BaseLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <div className="flex h-screen flex-col">
      <MenuBar />
      <DraftRecoveryManager />
      <AutoSaveManager />
      <main className="flex-1 overflow-hidden">{children}</main>
    </div>
  );
}
