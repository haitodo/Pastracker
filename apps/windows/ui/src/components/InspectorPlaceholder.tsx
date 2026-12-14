import type { SidebarMenuKey } from "../sidebarLayout";
import { NavTabIcon } from "./NavIcons";

const messages = {
  timeline: ["ブロックが選択されていません", "カレンダーでブロックを選ぶと、ここに詳細が表示されます。"],
  apps: ["アプリ・サイトが選択されていません", "一覧から選ぶと、利用時間や内訳が表示されます。"],
  history: ["履歴が選択されていません", "一覧から履歴を選ぶと、ページやアプリタイトルの詳細が表示されます。"],
};

export function InspectorPlaceholder({ tab }: { tab: SidebarMenuKey }) {
  const [title, hint] = messages[tab];
  return (
    <div className="inspector-empty" role="status">
      <NavTabIcon tab={tab} />
      <h2>{title}</h2>
      <p>{hint}</p>
    </div>
  );
}
