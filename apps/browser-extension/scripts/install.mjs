import fs from "node:fs";
import path from "node:path";

const dist = path.resolve(import.meta.dirname, "../dist");
const unpacked = path.join(dist, "unpacked");
const idFile = path.join(dist, "extension-id.txt");

if (!fs.existsSync(path.join(unpacked, "manifest.json")) || !fs.existsSync(idFile)) {
  console.error("先に package.bat または unpacked.bat を実行してください。");
  process.exit(1);
}

console.log("Pastracker ブラウザ拡張機能の手動インストール\n");
console.log("1. Chrome で chrome://extensions または Edge で edge://extensions を開きます。");
console.log("2. 開発者モードを有効にし、「パッケージ化されていない拡張機能を読み込む」を選びます。");
console.log("3. 次のフォルダーを指定します。導入後もこのフォルダーは残してください。");
console.log("  ", unpacked);

if (fs.readdirSync(dist).some((name) => name.endsWith(".crx"))) {
  console.log("\nローカル CRX の導入が許可されている環境では、package.bat で作成した");
  console.log("CRX を拡張機能の管理画面にドラッグして導入することもできます。");
}

console.log("\nWindows 版のインストーラーまたは設定で「ブラウザ連携を有効にする」を選びます。");
console.log("同梱版と同じ ID なら追加設定は不要です。別の ID の場合のみ、Windows 版の");
console.log("「設定」→「ブラウザ連携」→「詳細設定」で次の ID を登録します。");
console.log(fs.readFileSync(idFile, "utf8").trim());
