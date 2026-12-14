import { useState } from "react";
import { deleteCategory, reorderCategories, upsertCategory } from "../../api";
import type { CategoryDef, CategoryRole } from "../../types";

const SWATCH_PALETTE = [
  "#4154B3",
  "#0D9488",
  "#7C5CFA",
  "#E85D3F",
  "#D97706",
  "#16A34A",
  "#DB2777",
  "#64748B",
];

interface Props {
  categories: CategoryDef[];
  onClose: () => void;
  onUpdated: (next: CategoryDef[]) => void;
}

export function CategoryManagerModal({ categories, onClose, onUpdated }: Props) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingRole, setEditingRole] = useState<CategoryRole | null>(null);
  const [name, setName] = useState("");
  const [subtitle, setSubtitle] = useState("");
  const [colorHex, setColorHex] = useState(SWATCH_PALETTE[0]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const startNew = () => {
    setEditingId(null);
    setEditingRole(null);
    setName("");
    setSubtitle("");
    setColorHex(SWATCH_PALETTE[0]);
    setError(null);
  };

  const startEdit = (cat: CategoryDef) => {
    setEditingId(cat.id);
    setEditingRole(cat.role);
    setName(cat.name);
    setSubtitle(cat.subtitle);
    setColorHex(cat.color_hex);
    setError(null);
  };

  const handleSave = async () => {
    const trimmed = name.trim();
    if (!trimmed) {
      setError("カテゴリ名を入力してください。");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const next = await upsertCategory({
        id: editingId,
        name: trimmed,
        subtitle: subtitle.trim(),
        colorHex,
        role: editingRole,
      });
      onUpdated(next);
      startNew();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (id: string) => {
    setBusy(true);
    setError(null);
    try {
      const next = await deleteCategory(id);
      onUpdated(next);
      if (editingId === id) startNew();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleMove = async (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= categories.length) return;
    const ids = categories.map((c) => c.id);
    const [moved] = ids.splice(index, 1);
    ids.splice(target, 0, moved);
    setBusy(true);
    try {
      const next = await reorderCategories(ids);
      onUpdated(next);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="tl-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="カテゴリ管理"
      onClick={onClose}
    >
      <div className="tl-modal" onClick={(e) => e.stopPropagation()}>
        <div className="tl-modal-header">
          <div>
            <h2 className="section-title">カテゴリの管理</h2>
            <p className="tl-muted-sm">
              タイムラインと集計に使うカテゴリ名・カラー・表示順を自由に構成できます。
            </p>
          </div>
          <button
            type="button"
            className="icon-circle-btn"
            onClick={onClose}
            aria-label="閉じる"
          >
            ✕
          </button>
        </div>

        <div className="tl-modal-body">
          <div className="tl-cat-manager-list">
            {categories.map((cat, idx) => (
              <div
                key={cat.id}
                className={`tl-cat-manager-row ${editingId === cat.id ? "editing" : ""}`}
              >
                <span className="tl-cat-dot-lg" style={{ background: cat.color_hex }} />
                <div className="tl-cat-manager-info">
                  <div className="tl-cat-manager-name">
                    <strong>{cat.name}</strong>
                    {cat.is_system && <span className="tl-sys-badge">既定</span>}
                  </div>
                  {cat.subtitle && <div className="tl-muted-xs">{cat.subtitle}</div>}
                </div>
                <div className="tl-cat-manager-actions">
                  <button
                    type="button"
                    className="tl-icon-mini"
                    disabled={busy || idx === 0}
                    onClick={() => handleMove(idx, -1)}
                    title="上へ移動"
                    aria-label="上へ移動"
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    className="tl-icon-mini"
                    disabled={busy || idx === categories.length - 1}
                    onClick={() => handleMove(idx, 1)}
                    title="下へ移動"
                    aria-label="下へ移動"
                  >
                    ↓
                  </button>
                  <button
                    type="button"
                    className="pill-btn"
                    style={{ minHeight: 24, padding: "1px 8px", fontSize: 11.5 }}
                    disabled={busy}
                    onClick={() => startEdit(cat)}
                  >
                    編集
                  </button>
                  {!cat.is_system && (
                    <button
                      type="button"
                      className="pill-btn danger"
                      style={{ minHeight: 24, padding: "1px 8px", fontSize: 11.5 }}
                      disabled={busy}
                      onClick={() => handleDelete(cat.id)}
                    >
                      削除
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>

          <div className="tl-cat-form">
            <div className="tl-cat-form-head">
              <strong style={{ fontSize: 13 }}>
                {editingId ? "カテゴリを編集" : "新しいカテゴリを追加"}
              </strong>
              {editingId && (
                <button type="button" className="tl-link-btn" onClick={startNew}>
                  新規追加に切り替え
                </button>
              )}
            </div>

            <div className="tl-form-grid">
              <label className="tl-field">
                <span>カテゴリ名</span>
                <input
                  type="text"
                  className="tl-input"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="例：設計・執筆、ミーティング"
                  maxLength={32}
                />
              </label>

              <label className="tl-field">
                <span>説明（任意）</span>
                <input
                  type="text"
                  className="tl-input"
                  value={subtitle}
                  onChange={(e) => setSubtitle(e.target.value)}
                  placeholder="例：仕様書・ドキュメント作成"
                  maxLength={64}
                />
              </label>
            </div>

            <div className="tl-field" style={{ marginTop: 8 }}>
              <span>カラー</span>
              <div className="tl-swatch-row">
                {SWATCH_PALETTE.map((hex) => (
                  <button
                    key={hex}
                    type="button"
                    className={`tl-swatch-btn ${colorHex.toLowerCase() === hex.toLowerCase() ? "active" : ""}`}
                    style={{ background: hex }}
                    onClick={() => setColorHex(hex)}
                    aria-label={`カラー ${hex}`}
                  />
                ))}
                <label className="tl-color-custom" title="カスタムカラー">
                  <input
                    type="color"
                    value={colorHex}
                    onChange={(e) => setColorHex(e.target.value)}
                  />
                  <span className="mono">{colorHex.toUpperCase()}</span>
                </label>
              </div>
            </div>

            {error && <div className="tl-error-msg">{error}</div>}

            <div className="tl-form-actions">
              <button type="button" className="pill-btn" onClick={onClose}>
                閉じる
              </button>
              <button type="button" className="pill-btn primary" disabled={busy} onClick={handleSave}>
                {editingId ? "変更を保存" : "カテゴリを追加"}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
