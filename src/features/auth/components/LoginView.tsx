import React, { useState } from 'react';
import { Loader2, Lock, ShieldCheck } from 'lucide-react';
import { ApiHttpError } from '../../../shared/api/client';
import type { AuthUser } from '../../../shared/types';
import { authApi } from '../api';

interface LoginViewProps {
  onBeforeLogin: () => void;
  onLoginSuccess: (user: AuthUser, meta?: { newDeviceLogin?: boolean }) => Promise<void> | void;
}

export const LoginView: React.FC<LoginViewProps> = ({ onBeforeLogin, onLoginSuccess }) => {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [needTotp, setNeedTotp] = useState(false);
  const [useRecovery, setUseRecovery] = useState(false);
  const [totpCode, setTotpCode] = useState('');
  const [recoveryCode, setRecoveryCode] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setError('');
    try {
      onBeforeLogin();
      const res = await authApi.login(username, password, {
        totpCode: needTotp && !useRecovery ? totpCode : undefined,
        recoveryCode: needTotp && useRecovery ? recoveryCode : undefined,
      });
      setPassword('');
      setTotpCode('');
      setRecoveryCode('');
      setNeedTotp(false);
      await onLoginSuccess(res.user, { newDeviceLogin: res.newDeviceLogin });
    } catch (err) {
      if (err instanceof ApiHttpError && (err.code === 'TOTP_REQUIRED' || err.code === 'INVALID_TOTP' || err.payload?.totpRequired)) {
        setNeedTotp(true);
      }
      setError((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-slate-50 p-4">
      <div className="w-full max-w-sm rounded-3xl border border-slate-200 bg-white p-8 shadow-lg space-y-6">
        <div className="text-center space-y-2">
          <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl bg-indigo-600 text-white shadow-md">
            {needTotp ? <ShieldCheck className="h-7 w-7" /> : <Lock className="h-7 w-7" />}
          </div>
          <h1 className="text-xl font-extrabold text-slate-900">期末突击舱 · 多人独立学习</h1>
          <p className="text-xs text-slate-500 leading-relaxed">
            共享课程资料、精讲与公共题库；你的刷题、错题、掌握率、模拟卷与背诵进度完全独立并支持跨设备同步。
          </p>
        </div>
        <form onSubmit={handleSubmit} className="space-y-3.5">
          <div>
            <label className="block text-xs font-semibold text-slate-600 mb-1">用户名</label>
            <input
              type="text"
              required
              autoFocus
              autoComplete="username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="请输入个人用户名"
              className="w-full rounded-xl border border-slate-300 px-4 py-2.5 text-sm focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-100"
            />
          </div>
          <div>
            <label className="block text-xs font-semibold text-slate-600 mb-1">密码</label>
            <input
              type="password"
              required
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="请输入登录密码"
              className="w-full rounded-xl border border-slate-300 px-4 py-2.5 text-sm focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-100"
            />
          </div>
          {needTotp && (
            <div className="rounded-xl border border-indigo-200 bg-indigo-50/50 p-3 space-y-2">
              <div className="flex items-center justify-between">
                <label className="text-xs font-bold text-indigo-900">
                  {useRecovery ? '管理员一次性恢复码' : '管理员 6 位动态验证码 (TOTP)'}
                </label>
                <button
                  type="button"
                  onClick={() => {
                    setUseRecovery((v) => !v);
                    setTotpCode('');
                    setRecoveryCode('');
                  }}
                  className="text-[11px] font-semibold text-indigo-600 hover:underline"
                >
                  {useRecovery ? '改用动态验证码' : '使用恢复码'}
                </button>
              </div>
              {useRecovery ? (
                <input
                  type="text"
                  required
                  value={recoveryCode}
                  onChange={(e) => setRecoveryCode(e.target.value)}
                  placeholder="例如 A1B2C-D3E4F"
                  className="w-full rounded-lg border border-indigo-300 bg-white px-3 py-2 text-sm font-mono uppercase focus:border-indigo-500 focus:outline-none"
                />
              ) : (
                <input
                  type="text"
                  inputMode="numeric"
                  maxLength={6}
                  required
                  value={totpCode}
                  onChange={(e) => setTotpCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  placeholder="输入验证器 App 中的 6 位数字"
                  className="w-full rounded-lg border border-indigo-300 bg-white px-3 py-2 text-sm font-mono tracking-widest focus:border-indigo-500 focus:outline-none"
                />
              )}
            </div>
          )}
          {error && <div className="rounded-lg bg-rose-50 px-3 py-2 text-xs text-rose-600">{error}</div>}
          <button
            type="submit"
            disabled={submitting}
            className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-indigo-600 py-3 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
          >
            {submitting && <Loader2 className="h-4 w-4 animate-spin" />}
            {needTotp ? '验证并登录' : '登录进入个人复习舱'}
          </button>
        </form>
        <div className="text-center text-[11px] text-slate-400">
          本系统不开放公开注册，如需账号或忘记密码请联系管理员创建/重置。
        </div>
      </div>
    </div>
  );
};
