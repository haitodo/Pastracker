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

console.log("\nWindows 版と連携する場合は、設定の「PC ブラウザ拡張とのローカル連携」で");
console.log("次の拡張機能 ID を入力し、「ローカル連携を登録」を押します。");
console.log(fs.readFileSync(idFile, "utf8").trim());
