import React, { useEffect, useState } from 'react';
import { X, ShieldCheck, Laptop, LogOut, Loader2, KeyRound, Copy, Check } from 'lucide-react';
import { ApiHttpError } from '../../../shared/api/client';
import type { ActiveSessionInfo, AuthUser } from '../../../shared/types';
import { authApi } from '../api';

interface AccountSecurityModalProps {
  open: boolean;
  user: AuthUser;
  onClose: () => void;
  onSignedOutAll: () => void;
  onUserUpdated: (patch: Partial<AuthUser>) => void;
}

export const AccountSecurityModal: React.FC<AccountSecurityModalProps> = ({
  open,
  user,
  onClose,
  onSignedOutAll,
  onUserUpdated,
}) => {
  const [sessions, setSessions] = useState<ActiveSessionInfo[]>([]);
  const [loading, setLoading] = useState(false);
  const [msg, setMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Re-auth modal inline state
  const [needReauth, setNeedReauth] = useState(false);
  const [reauthPwd, setReauthPwd] = useState('');
  const [reauthTotp, setReauthTotp] = useState('');

  // Admin TOTP setup state
  const [totpSetup, setTotpSetup] = useState<{ secret: string; otpauthUri: string } | null>(null);
  const [totpVerifyCode, setTotpVerifyCode] = useState('');
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
  const [copiedRecovery, setCopiedRecovery] = useState(false);
  const [busy, setBusy] = useState(false);

  const loadSessions = async () => {
    setLoading(true);
    try {
      const list = await authApi.listSessions();
      setSessions(list);
    } catch (err) {
      setMsg({ type: 'err', text: (err as Error).message });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (open) {
      setMsg(null);
      setNeedReauth(false);
      setTotpSetup(null);
      setTotpVerifyCode('');
      setRecoveryCodes([]);
      void loadSessions();
    }
  }, [open]);

  if (!open) return null;

  const handleRevokeOne = async (sessionId: string) => {
    setMsg(null);
    try {
      const res = await authApi.revokeSession(sessionId);
      if (res.revokedCurrent) {
        onSignedOutAll();
        return;
      }
      setMsg({ type: 'ok', text: '已撤销该设备的登录会话。' });
      await loadSessions();
    } catch (err) {
      setMsg({ type: 'err', text: (err as Error).message });
    }
  };

  const handleLogoutAll = async () => {
    if (!confirm('确定退出当前账号在所有设备上的登录吗？操作后所有设备均需重新输入密码登录。')) return;
    setBusy(true);
    setMsg(null);
    try {
      await authApi.logoutAll();
      onSignedOutAll();
    } catch (err) {
      setMsg({ type: 'err', text: `退出所有设备失败：${(err as Error).message}` });
    } finally {
      setBusy(false);
    }
  };

  const handleReauthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setMsg(null);
    try {
      await authApi.reauth(reauthPwd, user.totpEnabled ? reauthTotp : undefined);
      setNeedReauth(false);
      setReauthPwd('');
      setReauthTotp('');
      setMsg({ type: 'ok', text: '管理员身份二次验证通过（10 分钟内有效），请重试刚才的操作。' });
    } catch (err) {
      setMsg({ type: 'err', text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };

  const handleStartTotpSetup = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const res = await authApi.setupTotp();
      setTotpSetup({ secret: res.secret, otpauthUri: res.otpauthUri });
    } catch (err) {
      if (err instanceof ApiHttpError && err.code === 'REAUTH_REQUIRED') {
        setNeedReauth(true);
      }
      setMsg({ type: 'err', text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };

  const handleEnableTotp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!totpSetup) return;
    setBusy(true);
    setMsg(null);
    try {
      const res = await authApi.enableTotp(totpVerifyCode, totpSetup.secret);
      setRecoveryCodes(res.recoveryCodes);
      setTotpSetup(null);
      setTotpVerifyCode('');
      onUserUpdated({ totpEnabled: true });
      setMsg({ type: 'ok', text: '已启用管理员双因素认证 (TOTP)！请务必妥善保存下方一次性恢复码。' });
    } catch (err) {
      if (err instanceof ApiHttpError && err.code === 'REAUTH_REQUIRED') {
        setNeedReauth(true);
      }
      setMsg({ type: 'err', text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };

  const handleDisableTotp = async () => {
    if (!confirm('确定关闭管理员双因素认证 (TOTP) 吗？建议仅在更换验证器设备时临时关闭。')) return;
    setBusy(true);
    setMsg(null);
    try {
      await authApi.disableTotp();
      onUserUpdated({ totpEnabled: false });
      setRecoveryCodes([]);
      setMsg({ type: 'ok', text: '已关闭双因素认证。' });
    } catch (err) {
      if (err instanceof ApiHttpError && err.code === 'REAUTH_REQUIRED') {
        setNeedReauth(true);
      }
      setMsg({ type: 'err', text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4 backdrop-blur-xs">
      <div className="w-full max-w-2xl max-h-[88vh] flex flex-col rounded-2xl border border-slate-200 bg-white shadow-2xl overflow-hidden">
        <div className="flex items-center justify-between border-b border-slate-100 px-6 py-4">
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-5 w-5 text-indigo-600" />
            <div>
              <h2 className="text-base font-extrabold text-slate-900">账号安全与活跃设备会话</h2>
              <p className="text-xs text-slate-500">
                {user.role === 'admin'
                  ? '管理员会话闲置 15 分钟自动过期、绝对有效期 8 小时；支持 TOTP 双因素认证'
                  : '查看并管理当前账号的活跃登录设备，随时可一键注销所有设备'}
              </p>
            </div>
          </div>
          <button onClick={onClose} className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700">
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="p-6 overflow-y-auto space-y-5">
          {msg && (
            <div
              className={`rounded-xl border px-4 py-2.5 text-xs font-medium ${
                msg.type === 'ok'
                  ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                  : 'border-rose-200 bg-rose-50 text-rose-800'
              }`}
            >
              {msg.text}
            </div>
          )}

          {needReauth && (
            <form onSubmit={handleReauthSubmit} className="rounded-2xl border border-amber-300 bg-amber-50 p-4 space-y-2.5">
              <div className="text-xs font-bold text-amber-900 flex items-center gap-1.5">
                <KeyRound className="h-4 w-4" /> 敏感操作需要重新验证管理员身份
              </div>
              <div className="flex flex-wrap gap-2">
                <input
                  type="password"
                  required
                  value={reauthPwd}
                  onChange={(e) => setReauthPwd(e.target.value)}
                  placeholder="当前管理员密码"
                  className="flex-1 min-w-[160px] rounded-lg border border-amber-300 bg-white px-3 py-1.5 text-xs"
                />
                {user.totpEnabled && (
                  <input
                    type="text"
                    inputMode="numeric"
                    maxLength={6}
                    required
                    value={reauthTotp}
                    onChange={(e) => setReauthTotp(e.target.value.replace(/\D/g, '').slice(0, 6))}
                    placeholder="6 位 TOTP 验证码"
                    className="w-36 rounded-lg border border-amber-300 bg-white px-3 py-1.5 text-xs font-mono"
                  />
                )}
                <button
                  type="submit"
                  disabled={busy}
                  className="rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-amber-700 disabled:opacity-50"
                >
                  验证身份
                </button>
              </div>
            </form>
          )}

          {/* Admin 2FA (TOTP) Section */}
          {user.role === 'admin' && (
            <div className="rounded-2xl border border-indigo-100 bg-indigo-50/40 p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <div className="text-xs font-extrabold text-indigo-950">管理员双因素认证 (TOTP / 身份验证器)</div>
                  <div className="text-[11px] text-slate-600">
                    状态：{user.totpEnabled ? '已启用（登录需校验 6 位动态码）' : '未启用（强烈建议立即启用）'}
                  </div>
                </div>
                {user.totpEnabled ? (
                  <button
                    onClick={handleDisableTotp}
                    disabled={busy}
                    className="rounded-xl border border-rose-200 bg-white px-3 py-1.5 text-xs font-bold text-rose-700 hover:bg-rose-50 disabled:opacity-50"
                  >
                    关闭 2FA
                  </button>
                ) : (
                  <button
                    onClick={handleStartTotpSetup}
                    disabled={busy}
                    className="rounded-xl bg-indigo-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-indigo-700 disabled:opacity-50"
                  >
                    配置 TOTP 2FA
                  </button>
                )}
              </div>

              {totpSetup && (
                <form onSubmit={handleEnableTotp} className="rounded-xl border border-indigo-200 bg-white p-3.5 space-y-2.5 text-xs">
                  <div className="font-bold text-slate-800">
                    第 1 步：在 Google Authenticator / 1Password / Microsoft Authenticator 中添加密钥：
                  </div>
                  <div className="rounded-lg bg-slate-100 p-2.5 font-mono text-xs break-all select-all text-slate-900">
                    密钥：{totpSetup.secret}
                  </div>
                  <div className="text-[11px] text-slate-500 break-all">URI：{totpSetup.otpauthUri}</div>
                  <div className="font-bold text-slate-800 pt-1">第 2 步：输入验证器显示的 6 位验证码完成绑定：</div>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      inputMode="numeric"
                      maxLength={6}
                      required
                      value={totpVerifyCode}
                      onChange={(e) => setTotpVerifyCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                      placeholder="6 位数字验证码"
                      className="w-40 rounded-lg border border-slate-300 px-3 py-1.5 font-mono text-xs"
                    />
                    <button
                      type="submit"
                      disabled={busy}
                      className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-emerald-700"
                    >
                      验证并启用
                    </button>
                  </div>
                </form>
              )}

              {recoveryCodes.length > 0 && (
                <div className="rounded-xl border border-amber-300 bg-amber-50 p-3.5 space-y-2 text-xs">
                  <div className="flex items-center justify-between">
                    <span className="font-bold text-amber-900">一次性应急恢复码（仅展示一次，请离线妥善保存）</span>
                    <button
                      type="button"
                      onClick={() => {
                        void navigator.clipboard?.writeText(recoveryCodes.join('\n'));
                        setCopiedRecovery(true);
                        setTimeout(() => setCopiedRecovery(false), 2000);
                      }}
                      className="inline-flex items-center gap-1 rounded-lg bg-white px-2 py-1 text-[11px] font-semibold text-amber-900 border border-amber-200"
                    >
                      {copiedRecovery ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
                      {copiedRecovery ? '已复制' : '复制全部'}
                    </button>
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5 font-mono text-xs">
                    {recoveryCodes.map((code) => (
                      <div key={code} className="rounded bg-white px-2 py-1 text-center border border-amber-200">
                        {code}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Active Sessions List */}
          <div className="space-y-2.5">
            <div className="flex items-center justify-between">
              <div className="text-xs font-extrabold text-slate-800 flex items-center gap-1.5">
                <Laptop className="h-4 w-4 text-slate-500" /> 我的活跃登录设备 ({sessions.length})
              </div>
              <button
                onClick={handleLogoutAll}
                disabled={busy}
                className="inline-flex items-center gap-1 rounded-xl border border-rose-200 bg-rose-50 px-3 py-1.5 text-xs font-bold text-rose-700 hover:bg-rose-100 disabled:opacity-50"
              >
                <LogOut className="h-3.5 w-3.5" /> 退出全部设备
              </button>
            </div>

            <div className="rounded-2xl border border-slate-200 divide-y divide-slate-100 overflow-hidden">
              {loading ? (
                <div className="p-6 text-center text-xs text-slate-400">
                  <Loader2 className="h-4 w-4 animate-spin inline mr-1.5" /> 加载会话列表...
                </div>
              ) : sessions.length === 0 ? (
                <div className="p-6 text-center text-xs text-slate-400">暂无活跃会话</div>
              ) : (
                sessions.map((s) => (
                  <div key={s.sessionId} className="p-3.5 flex items-center justify-between gap-3 text-xs">
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex items-center gap-1.5">
                        <span className="font-bold text-slate-900 truncate max-w-[340px]" title={s.deviceInfo}>
                          {s.deviceInfo || '未知设备'}
                        </span>
                        {s.isCurrent && (
                          <span className="rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] font-bold text-emerald-700">
                            当前设备
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] text-slate-500">
                        IP: {s.ipAddress || '未知'} · 最近活跃: {s.lastSeenAt.slice(0, 16).replace('T', ' ')}
                      </div>
                    </div>
                    <button
                      onClick={() => handleRevokeOne(s.sessionId)}
                      className="shrink-0 rounded-lg border border-slate-200 px-2.5 py-1 text-[11px] font-semibold text-rose-600 hover:bg-rose-50"
                    >
                      {s.isCurrent ? '注销本机' : '强制下线'}
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
