import React, { useEffect, useRef, useState } from 'react';
import {
  Camera,
  Check,
  KeyRound,
  Loader2,
  RotateCcw,
  Shield,
  Upload,
  X,
  ZoomIn,
} from 'lucide-react';
import type { AuthUser } from '../../../shared/types';
import { authApi } from '../api';
import { UserAvatar } from './UserAvatar';

interface ProfileSettingsModalProps {
  user: AuthUser;
  onUpdated: (user: AuthUser) => void;
  onOpenChangePassword: () => void;
  onOpenSecurity: () => void;
  onClose: () => void;
}

interface CropSession {
  img: HTMLImageElement;
  naturalW: number;
  naturalH: number;
  zoom: number;
  offsetX: number;
  offsetY: number;
}

const CROP_VIEW_PX = 220;
const EXPORT_AVATAR_PX = 320;

async function loadOrientedImageFromFile(file: File): Promise<HTMLImageElement> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
      const c = document.createElement('canvas');
      c.width = bmp.width;
      c.height = bmp.height;
      const ctx = c.getContext('2d');
      if (ctx) {
        ctx.drawImage(bmp, 0, 0);
        bmp.close();
        const url = c.toDataURL('image/png');
        return await new Promise<HTMLImageElement>((resolve, reject) => {
          const im = new Image();
          im.onload = () => resolve(im);
          im.onerror = () => reject(new Error('无法解析所选图片'));
          im.src = url;
        });
      }
      bmp.close();
    } catch {
      // Fallback to standard FileReader below
    }
  }
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('图片读取失败'));
    reader.readAsDataURL(file);
  });
  return await new Promise<HTMLImageElement>((resolve, reject) => {
    const im = new Image();
    im.onload = () => resolve(im);
    im.onerror = () => reject(new Error('不支持的图片格式（若为 HEIC 请在系统相册转为 JPEG/PNG 后上传）'));
    im.src = dataUrl;
  });
}

export const ProfileSettingsModal: React.FC<ProfileSettingsModalProps> = ({
  user,
  onUpdated,
  onOpenChangePassword,
  onOpenSecurity,
  onClose,
}) => {
  const [displayName, setDisplayName] = useState(user.displayName);
  const [school, setSchool] = useState(user.school || '');
  const [major, setMajor] = useState(user.major || '');
  const [avatarUrl, setAvatarUrl] = useState<string | null>(user.avatarUrl || null);

  const [saving, setSaving] = useState(false);
  const [avatarBusy, setAvatarBusy] = useState(false);
  const [error, setError] = useState('');
  const [okMsg, setOkMsg] = useState('');

  // Interactive circular crop state
  const [crop, setCrop] = useState<CropSession | null>(null);
  const cropCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const dragRef = useRef<{ active: boolean; startX: number; startY: number; baseX: number; baseY: number }>({
    active: false,
    startX: 0,
    startY: 0,
    baseX: 0,
    baseY: 0,
  });
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Render live circular crop preview whenever zoom/pan updates
  useEffect(() => {
    if (!crop || !cropCanvasRef.current) return;
    const canvas = cropCanvasRef.current;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = CROP_VIEW_PX * dpr;
    canvas.height = CROP_VIEW_PX * dpr;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, CROP_VIEW_PX, CROP_VIEW_PX);
    ctx.fillStyle = '#f1f5f9';
    ctx.fillRect(0, 0, CROP_VIEW_PX, CROP_VIEW_PX);

    const baseScale = CROP_VIEW_PX / Math.min(crop.naturalW, crop.naturalH);
    const drawW = crop.naturalW * baseScale * crop.zoom;
    const drawH = crop.naturalH * baseScale * crop.zoom;
    const dx = (CROP_VIEW_PX - drawW) / 2 + crop.offsetX;
    const dy = (CROP_VIEW_PX - drawH) / 2 + crop.offsetY;
    ctx.drawImage(crop.img, dx, dy, drawW, drawH);

    // Subtle circular mask overlay
    ctx.fillStyle = 'rgba(15, 23, 42, 0.36)';
    ctx.beginPath();
    ctx.rect(0, 0, CROP_VIEW_PX, CROP_VIEW_PX);
    ctx.arc(CROP_VIEW_PX / 2, CROP_VIEW_PX / 2, CROP_VIEW_PX / 2 - 4, 0, Math.PI * 2, true);
    ctx.fill();

    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(CROP_VIEW_PX / 2, CROP_VIEW_PX / 2, CROP_VIEW_PX / 2 - 4, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }, [crop]);

  const handleSelectAvatarFile = async (file: File | undefined) => {
    if (!file) return;
    setError('');
    setOkMsg('');
    try {
      const img = await loadOrientedImageFromFile(file);
      setCrop({
        img,
        naturalW: img.naturalWidth || img.width,
        naturalH: img.naturalHeight || img.height,
        zoom: 1,
        offsetX: 0,
        offsetY: 0,
      });
    } catch (err) {
      setError((err as Error).message || '图片加载失败');
    }
  };

  const handleConfirmCropUpload = async () => {
    if (!crop || avatarBusy) return;
    setAvatarBusy(true);
    setError('');
    try {
      const out = document.createElement('canvas');
      out.width = EXPORT_AVATAR_PX;
      out.height = EXPORT_AVATAR_PX;
      const ctx = out.getContext('2d');
      if (!ctx) throw new Error('无法初始化图片画布');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, EXPORT_AVATAR_PX, EXPORT_AVATAR_PX);

      const scaleFactor = EXPORT_AVATAR_PX / CROP_VIEW_PX;
      const baseScale = CROP_VIEW_PX / Math.min(crop.naturalW, crop.naturalH);
      const drawW = crop.naturalW * baseScale * crop.zoom * scaleFactor;
      const drawH = crop.naturalH * baseScale * crop.zoom * scaleFactor;
      const dx = (EXPORT_AVATAR_PX - drawW) / 2 + crop.offsetX * scaleFactor;
      const dy = (EXPORT_AVATAR_PX - drawH) / 2 + crop.offsetY * scaleFactor;
      ctx.drawImage(crop.img, dx, dy, drawW, drawH);

      const dataUrl = out.toDataURL('image/jpeg', 0.88);
      const res = await authApi.uploadAvatar(dataUrl);
      setAvatarUrl(res.user.avatarUrl || null);
      setCrop(null);
      setOkMsg('头像已更新');
      onUpdated(res.user);
    } catch (err) {
      setError((err as Error).message || '头像上传失败');
    } finally {
      setAvatarBusy(false);
    }
  };

  const handleResetAvatar = async () => {
    if (avatarBusy) return;
    setAvatarBusy(true);
    setError('');
    try {
      const res = await authApi.resetAvatar();
      setAvatarUrl(null);
      setOkMsg('已恢复默认头像');
      onUpdated(res.user);
    } catch (err) {
      setError((err as Error).message || '恢复默认头像失败');
    } finally {
      setAvatarBusy(false);
    }
  };

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    const cleanName = displayName.trim();
    const len = Array.from(cleanName).length;
    if (len < 2 || len > 24) {
      setError('昵称长度需在 2 至 24 个字符之间');
      return;
    }
    setSaving(true);
    setError('');
    setOkMsg('');
    try {
      const res = await authApi.updateProfile({
        displayName: cleanName,
        school: school.trim(),
        major: major.trim(),
      });
      onUpdated(res.user);
      setOkMsg('个人资料已保存');
      window.setTimeout(() => onClose(), 400);
    } catch (err) {
      setError((err as Error).message || '保存失败');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      data-testid="profile-settings-modal"
      className="fixed inset-0 z-[92] flex items-center justify-center bg-slate-950/50 p-4 backdrop-blur-xs"
      onClick={onClose}
    >
      <div
        className="w-full max-w-md rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-2xl overflow-hidden text-xs"
        onClick={(e) => e.stopPropagation()}
      >
        <input
          ref={fileInputRef}
          type="file"
          accept="image/jpeg,image/png,image/webp,image/heic,image/heif,image/*"
          data-testid="profile-avatar-file-input"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = '';
            void handleSelectAvatarFile(f);
          }}
        />

        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-100 dark:border-slate-800 px-5 py-3.5">
          <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">个人资料</h3>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSaveProfile} className="p-5 space-y-4">
          {error && (
            <div data-testid="profile-error-banner" className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-rose-700">
              {error}
            </div>
          )}
          {okMsg && (
            <div data-testid="profile-ok-banner" className="rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-emerald-700 flex items-center gap-1.5">
              <Check className="h-3.5 w-3.5" /> {okMsg}
            </div>
          )}

          {/* Avatar Section / Interactive Circular Cropper */}
          {crop ? (
            <div className="flex flex-col items-center gap-3 rounded-2xl border border-slate-200 dark:border-slate-700 bg-slate-50/70 dark:bg-slate-800/50 p-4">
              <div className="text-[11px] font-medium text-slate-500">拖动图片调整位置，滑块缩放裁剪</div>
              <canvas
                ref={cropCanvasRef}
                style={{ width: CROP_VIEW_PX, height: CROP_VIEW_PX, touchAction: 'none' }}
                onPointerDown={(e) => {
                  e.currentTarget.setPointerCapture(e.pointerId);
                  dragRef.current = {
                    active: true,
                    startX: e.clientX,
                    startY: e.clientY,
                    baseX: crop.offsetX,
                    baseY: crop.offsetY,
                  };
                }}
                onPointerMove={(e) => {
                  if (!dragRef.current.active) return;
                  const dx = e.clientX - dragRef.current.startX;
                  const dy = e.clientY - dragRef.current.startY;
                  setCrop((prev) => (prev ? { ...prev, offsetX: dragRef.current.baseX + dx, offsetY: dragRef.current.baseY + dy } : null));
                }}
                onPointerUp={() => {
                  dragRef.current.active = false;
                }}
                className="rounded-xl cursor-grab active:cursor-grabbing shadow-xs"
              />
              <div className="flex w-full max-w-[220px] items-center gap-2">
                <ZoomIn className="h-3.5 w-3.5 text-slate-400 shrink-0" />
                <input
                  type="range"
                  min={1}
                  max={3}
                  step={0.05}
                  value={crop.zoom}
                  onChange={(e) => setCrop((prev) => (prev ? { ...prev, zoom: Number(e.target.value) } : null))}
                  className="flex-1 accent-[#5546F5]"
                />
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setCrop(null)}
                  className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-1.5 font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-50"
                >
                  取消裁剪
                </button>
                <button
                  type="button"
                  data-testid="profile-avatar-confirm-crop-btn"
                  disabled={avatarBusy}
                  onClick={() => void handleConfirmCropUpload()}
                  className="inline-flex items-center gap-1 rounded-lg bg-[#5546F5] px-3.5 py-1.5 font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
                >
                  {avatarBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Upload className="h-3.5 w-3.5" />}
                  使用该头像
                </button>
              </div>
            </div>
          ) : (
            <div className="flex flex-col items-center gap-2.5">
              <div className="relative group">
                <UserAvatar userId={user.id} displayName={displayName || user.displayName} avatarUrl={avatarUrl} size="xl" />
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="absolute inset-0 flex items-center justify-center rounded-full bg-slate-900/45 text-white opacity-0 group-hover:opacity-100 transition"
                  title="上传或更换头像"
                >
                  <Camera className="h-5 w-5" />
                </button>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  data-testid="profile-change-avatar-btn"
                  disabled={avatarBusy}
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-1.5 font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50"
                >
                  <Camera className="h-3.5 w-3.5 text-[#5546F5]" /> 更换头像
                </button>
                {avatarUrl && (
                  <button
                    type="button"
                    data-testid="profile-reset-avatar-btn"
                    disabled={avatarBusy}
                    onClick={() => void handleResetAvatar()}
                    className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 font-medium text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
                  >
                    <RotateCcw className="h-3 w-3" /> 恢复默认
                  </button>
                )}
              </div>
            </div>
          )}

          {/* Editable Nickname */}
          <div className="space-y-1">
            <div className="flex items-center justify-between">
              <label className="font-semibold text-slate-700 dark:text-slate-200">昵称</label>
              <span className="text-[10px] text-slate-400">{Array.from(displayName.trim()).length} / 24</span>
            </div>
            <input
              type="text"
              data-testid="profile-nickname-input"
              value={displayName}
              maxLength={24}
              onChange={(e) => setDisplayName(e.target.value)}
              placeholder="输入 2~24 位昵称"
              className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-2 text-xs text-slate-900 dark:text-slate-100 focus:border-[#5546F5] focus:outline-none"
            />
          </div>

          {/* Read-only System Identity */}
          <div className="grid grid-cols-2 gap-2.5 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-100 dark:border-slate-800 px-3 py-2.5">
            <div>
              <div className="text-[10px] text-slate-400">登录账号（只读）</div>
              <div className="font-mono font-semibold text-slate-700 dark:text-slate-200 mt-0.5" data-testid="profile-readonly-username">
                @{user.username}
              </div>
            </div>
            <div>
              <div className="text-[10px] text-slate-400">身份角色（只读）</div>
              <div className="font-semibold text-slate-700 dark:text-slate-200 mt-0.5">
                {user.role === 'admin' ? '超级管理员' : '学生'} · 正常
              </div>
            </div>
          </div>

          {/* School & Major */}
          <div className="grid grid-cols-2 gap-2.5">
            <div className="space-y-1">
              <label className="font-semibold text-slate-700 dark:text-slate-200">学校</label>
              <input
                type="text"
                data-testid="profile-school-input"
                value={school}
                maxLength={60}
                onChange={(e) => setSchool(e.target.value)}
                placeholder="选填"
                className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-2 text-xs text-slate-900 dark:text-slate-100 focus:border-[#5546F5] focus:outline-none"
              />
            </div>
            <div className="space-y-1">
              <label className="font-semibold text-slate-700 dark:text-slate-200">专业</label>
              <input
                type="text"
                data-testid="profile-major-input"
                value={major}
                maxLength={60}
                onChange={(e) => setMajor(e.target.value)}
                placeholder="选填"
                className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-2 text-xs text-slate-900 dark:text-slate-100 focus:border-[#5546F5] focus:outline-none"
              />
            </div>
          </div>

          {/* Security Quick Shortcuts */}
          <div className="flex items-center justify-between gap-2 pt-2 border-t border-slate-100 dark:border-slate-800">
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenChangePassword();
                }}
                className="inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-[11px] font-medium text-slate-500 hover:bg-slate-100 hover:text-slate-800 dark:hover:bg-slate-800"
              >
                <KeyRound className="h-3.5 w-3.5" /> 修改密码
              </button>
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenSecurity();
                }}
                className="inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-[11px] font-medium text-slate-500 hover:bg-slate-100 hover:text-slate-800 dark:hover:bg-slate-800"
              >
                <Shield className="h-3.5 w-3.5" /> 安全与2FA
              </button>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                className="rounded-xl px-3 py-1.5 font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                取消
              </button>
              <button
                type="submit"
                data-testid="profile-save-btn"
                disabled={saving}
                className="inline-flex items-center gap-1 rounded-xl bg-[#5546F5] px-4 py-1.5 font-bold text-white hover:bg-indigo-700 disabled:opacity-50"
              >
                {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                保存修改
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
};
