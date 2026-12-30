import React, { useEffect, useState } from 'react';
import {
  X,
  Users,
  Plus,
  KeyRound,
  Loader2,
  Shield,
  UserCheck,
  UserX,
  Trash2,
  Laptop,
  ScrollText,
  LogOut,
} from 'lucide-react';
import { api, ApiHttpError } from '../lib/api';
import type { ActiveSessionInfo, SecurityAuditLogItem } from '../shared/types';

interface ManagedUser {
  id: string;
  username: string;
  displayName: string;
  role: 'admin' | 'student';
  isActive: boolean;
  totpEnabled?: boolean;
  createdAt: string;
  lastLoginAt: string;
  stats: {
    attemptCount: number;
    mockExamCount: number;
    activeMistakeCount: number;
    totalStudyMinutes: number;
    activeSessions: number;
  };
}

interface AdminUsersModalProps {
  open: boolean;
  currentUserId: string;
  onClose: () => void;
}

export const AdminUsersModal: React.FC<AdminUsersModalProps> = ({ open, currentUserId, onClose }) => {
  const [tab, setTab] = useState<'users' | 'sessions' | 'audit'>('users');
  const [users, setUsers] = useState<ManagedUser[]>([]);
  const [sessions, setSessions] = useState<ActiveSessionInfo[]>([]);
  const [auditLogs, setAuditLogs] = useState<SecurityAuditLogItem[]>([]);
  const [loading, setLoading] = useState(false);

  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [school, setSchool] = useState('');
  const [major, setMajor] = useState('');
  const [role, setRole] = useState<'student' | 'admin'>('student');
  const [creating, setCreating] = useState(false);
  const [resetTarget, setResetTarget] = useState<ManagedUser | null>(null);
  const [resetPwd, setResetPwd] = useState('');

  // Inline step-up re-authentication when server demands REAUTH_REQUIRED
  const [needReauth, setNeedReauth] = useState(false);
  const [reauthPwd, setReauthPwd] = useState('');
  const [reauthTotp, setReauthTotp] = useState('');

  const [msg, setMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const handleApiError = (err: unknown) => {
    if (err instanceof ApiHttpError && err.code === 'REAUTH_REQUIRED') {
      setNeedReauth(true);
    }
    setMsg({ type: 'err', text: (err as Error).message });
  };

  const load = async (activeTab = tab) => {
    setLoading(true);
    try {
      if (activeTab === 'users') {
        const list = await api.get<ManagedUser[]>('/api/auth/users');
        setUsers(list);
      } else if (activeTab === 'sessions') {
        const list = await api.get<ActiveSessionInfo[]>('/api/auth/admin/sessions');
        setSessions(list);
      } else {
        const res = await api.get<{ items: SecurityAuditLogItem[] }>('/api/auth/admin/audit-logs?limit=80');
        setAuditLogs(res.items || []);
      }
    } catch (err) {
      handleApiError(err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (open) {
      setMsg(null);
      setNeedReauth(false);
      void load(tab);
    }
  }, [open, tab]);

  if (!open) return null;

  const handleReauth = async (e: React.FormEvent) => {
    e.preventDefault();
    setMsg(null);
    try {
      await api.post('/api/auth/reauth', {
        password: reauthPwd,
        ...(reauthTotp.trim() ? { totpCode: reauthTotp.trim() } : {}),
      });
      setNeedReauth(false);
      setReauthPwd('');
      setReauthTotp('');
      setMsg({ type: 'ok', text: '二次验证已通过（10 分钟内有效），请重试敏感操作。' });
    } catch (err) {
      setMsg({ type: 'err', text: (err as Error).message });
    }
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreating(true);
    setMsg(null);
    try {
      await api.post('/api/auth/users', { username, displayName, password, role, school, major });
      setUsername('');
      setDisplayName('');
      setPassword('');
      setSchool('');
      setMajor('');
      setRole('student');
      setMsg({ type: 'ok', text: '账号已创建！新用户首次登录可在「课程图书馆」自选课程或创建私人课程，个人记录完全独立。' });
      await load('users');
    } catch (err) {
      handleApiError(err);
    } finally {
      setCreating(false);
    }
  };

  const handleResetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!resetTarget) return;
    setMsg(null);
    try {
      await api.put(`/api/auth/users/${resetTarget.id}/reset-password`, {
        newPassword: resetPwd,
        revokeSessions: true,
      });
      setMsg({ type: 'ok', text: `已重置「${resetTarget.displayName} (${resetTarget.username})」的密码并强制撤销其全部历史会话。` });
      setResetTarget(null);
      setResetPwd('');
      await load('users');
    } catch (err) {
      handleApiError(err);
    }
  };

  const handleToggleActive = async (u: ManagedUser) => {
    setMsg(null);
    try {
      await api.patch(`/api/auth/users/${u.id}`, { isActive: !u.isActive });
      await load('users');
    } catch (err) {
      handleApiError(err);
    }
  };

  const handleRevokeUserSessions = async (u: ManagedUser) => {
    if (!confirm(`确定强制下线「${u.displayName} (${u.username})」的所有活跃设备吗？`)) return;
    setMsg(null);
    try {
      const res = await api.post<{ ok: boolean; revokedCount: number }>(`/api/auth/admin/users/${u.id}/revoke-sessions`);
      setMsg({ type: 'ok', text: `已撤销「${u.username}」的 ${res.revokedCount} 个活跃会话。` });
      await load(tab);
    } catch (err) {
      handleApiError(err);
    }
  };

  const handleRevokeSession = async (sessionId: string) => {
    setMsg(null);
    try {
      await api.delete(`/api/auth/admin/sessions/${encodeURIComponent(sessionId)}`);
      setMsg({ type: 'ok', text: '已强制撤销该设备会话。' });
      await load('sessions');
    } catch (err) {
      handleApiError(err);
    }
  };

  const handleDelete = async (u: ManagedUser) => {
    if (!confirm(`确定删除用户「${u.displayName} (${u.username})」及其全部个人学习记录？共享课程与公共题库不受影响。`)) return;
    setMsg(null);
    try {
      await api.delete(`/api/auth/users/${u.id}`);
      await load('users');
    } catch (err) {
      handleApiError(err);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4 backdrop-blur-xs">
      <div className="w-full max-w-4xl max-h-[88vh] flex flex-col rounded-2xl border border-slate-200 bg-white shadow-2xl overflow-hidden">
        <div className="flex items-center justify-between border-b border-slate-100 px-6 py-4">
          <div className="flex items-center gap-2">
            <Users className="h-5 w-5 text-indigo-600" />
            <div>
              <h2 className="text-base font-extrabold text-slate-900">多人账号与安全中心（仅管理员）</h2>
              <p className="text-xs text-slate-500">管理账号权限、实时监控与撤销活跃设备会话、审计登录及敏感管理操作</p>
            </div>
          </div>
          <button onClick={onClose} className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700">
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Sub-navigation Tabs */}
        <div className="flex items-center gap-2 border-b border-slate-100 px-6 py-2.5 bg-slate-50/70 text-xs font-bold">
          <button
            onClick={() => setTab('users')}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 transition ${
              tab === 'users' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-white'
            }`}
          >
            <Users className="h-3.5 w-3.5" /> 账号管理
          </button>
          <button
            onClick={() => setTab('sessions')}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 transition ${
              tab === 'sessions' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-white'
            }`}
          >
            <Laptop className="h-3.5 w-3.5" /> 全站活跃会话
          </button>
          <button
            onClick={() => setTab('audit')}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 transition ${
              tab === 'audit' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-white'
            }`}
          >
            <ScrollText className="h-3.5 w-3.5" /> 安全审计日志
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
            <form onSubmit={handleReauth} className="rounded-xl border border-amber-300 bg-amber-50 p-4 flex flex-wrap items-center gap-2 text-xs">
              <span className="font-bold text-amber-900">敏感管理操作需要重新认证：</span>
              <input
                type="password"
                required
                value={reauthPwd}
                onChange={(e) => setReauthPwd(e.target.value)}
                placeholder="输入当前管理员密码"
                className="flex-1 min-w-[160px] rounded-lg border border-amber-300 bg-white px-3 py-1.5"
              />
              <input
                type="text"
                inputMode="numeric"
                maxLength={6}
                value={reauthTotp}
                onChange={(e) => setReauthTotp(e.target.value.replace(/\D/g, '').slice(0, 6))}
                placeholder="TOTP 验证码（若已开启）"
                className="w-44 rounded-lg border border-amber-300 bg-white px-3 py-1.5 font-mono"
              />
              <button type="submit" className="rounded-lg bg-amber-600 px-3 py-1.5 font-bold text-white hover:bg-amber-700">
                验证通过
              </button>
            </form>
          )}

          {tab === 'users' && (
            <>
              {/* Create User Form */}
              <form onSubmit={handleCreate} className="rounded-2xl border border-indigo-100 bg-indigo-50/40 p-4 space-y-3">
                <div className="text-xs font-extrabold text-indigo-900 flex items-center gap-1.5">
                  <Plus className="h-4 w-4" /> 创建新成员账号（不开放公开注册）
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5">
                  <input
                    type="text"
                    required
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    placeholder="登录用户名 (如 alice)"
                    className="sm:col-span-3 rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs"
                  />
                  <input
                    type="text"
                    value={displayName}
                    onChange={(e) => setDisplayName(e.target.value)}
                    placeholder="显示昵称 (如 张同学)"
                    className="sm:col-span-3 rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs"
                  />
                  <input
                    type="password"
                    required
                    minLength={6}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="初始密码 (至少6位)"
                    className="sm:col-span-3 rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs"
                  />
                  <select
                    value={role}
                    onChange={(e) => setRole(e.target.value as 'student' | 'admin')}
                    className="sm:col-span-2 rounded-xl border border-slate-300 bg-white px-2 py-2 text-xs font-semibold"
                  >
                    <option value="student">普通用户</option>
                    <option value="admin">管理员</option>
                  </select>
                  <button
                    type="submit"
                    disabled={creating}
                    className="sm:col-span-1 inline-flex items-center justify-center rounded-xl bg-indigo-600 px-3 py-2 text-xs font-bold text-white hover:bg-indigo-700 disabled:opacity-50"
                  >
                    {creating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : '创建'}
                  </button>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <input
                    type="text"
                    value={school}
                    onChange={(e) => setSchool(e.target.value)}
                    placeholder="所属学校（选填，用于校级课程自动授权）"
                    className="rounded-xl border border-slate-300 bg-white px-3 py-1.5 text-xs"
                  />
                  <input
                    type="text"
                    value={major}
                    onChange={(e) => setMajor(e.target.value)}
                    placeholder="所属专业（选填）"
                    className="rounded-xl border border-slate-300 bg-white px-3 py-1.5 text-xs"
                  />
                </div>
              </form>

              {/* Reset Password Inline Box */}
              {resetTarget && (
                <form onSubmit={handleResetPassword} className="rounded-xl border border-amber-300 bg-amber-50 p-4 flex flex-wrap items-center gap-2 text-xs">
                  <span className="font-bold text-amber-900">
                    重置「{resetTarget.displayName} ({resetTarget.username})」密码：
                  </span>
                  <input
                    type="password"
                    required
                    minLength={6}
                    value={resetPwd}
                    onChange={(e) => setResetPwd(e.target.value)}
                    placeholder="输入新密码（至少6位）"
                    className="flex-1 min-w-[160px] rounded-lg border border-amber-300 bg-white px-3 py-1.5"
                  />
                  <button type="submit" className="rounded-lg bg-amber-600 px-3 py-1.5 font-bold text-white hover:bg-amber-700">
                    确认重置并下线
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setResetTarget(null);
                      setResetPwd('');
                    }}
                    className="rounded-lg px-2.5 py-1.5 text-slate-600 hover:bg-white"
                  >
                    取消
                  </button>
                </form>
              )}

              {/* User List */}
              <div className="rounded-2xl border border-slate-200 overflow-hidden">
                {loading ? (
                  <div className="p-8 text-center text-xs text-slate-400">
                    <Loader2 className="h-4 w-4 animate-spin inline mr-1.5" /> 加载账号列表...
                  </div>
                ) : (
                  <div className="divide-y divide-slate-100">
                    {users.map((u) => (
                      <div key={u.id} className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                        <div className="space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-sm font-bold text-slate-900">{u.displayName}</span>
                            <span className="font-mono text-xs text-slate-500">@{u.username}</span>
                            <span
                              className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-[10px] font-bold ${
                                u.role === 'admin' ? 'bg-indigo-100 text-indigo-800' : 'bg-slate-100 text-slate-600'
                              }`}
                            >
                              {u.role === 'admin' && <Shield className="h-3 w-3" />}
                              {u.role === 'admin' ? '管理员' : '普通用户'}
                            </span>
                            {u.totpEnabled && (
                              <span className="rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] font-bold text-emerald-700">
                                2FA 已启用
                              </span>
                            )}
                            {!u.isActive && (
                              <span className="rounded bg-rose-100 px-2 py-0.5 text-[10px] font-bold text-rose-700">已停用</span>
                            )}
                          </div>
                          <div className="text-[11px] text-slate-500 flex flex-wrap gap-3">
                            <span>答题 {u.stats.attemptCount} 次</span>
                            <span>模拟卷 {u.stats.mockExamCount} 套</span>
                            <span>活跃错题 {u.stats.activeMistakeCount} 题</span>
                            <span>学习 {u.stats.totalStudyMinutes} 分钟</span>
                            <span>在线设备 {u.stats.activeSessions}</span>
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                          <button
                            onClick={() => {
                              setResetTarget(u);
                              setResetPwd('');
                            }}
                            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                          >
                            <KeyRound className="h-3.5 w-3.5" /> 重置密码
                          </button>
                          {u.stats.activeSessions > 0 && (
                            <button
                              onClick={() => handleRevokeUserSessions(u)}
                              className="inline-flex items-center gap-1 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-xs font-medium text-amber-800 hover:bg-amber-100"
                              title="撤销该用户所有在线设备的登录会话"
                            >
                              <LogOut className="h-3.5 w-3.5" /> 踢下线
                            </button>
                          )}
                          {u.id !== currentUserId && (
                            <>
                              <button
                                onClick={() => handleToggleActive(u)}
                                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                              >
                                {u.isActive ? <UserX className="h-3.5 w-3.5 text-amber-600" /> : <UserCheck className="h-3.5 w-3.5 text-emerald-600" />}
                                {u.isActive ? '停用' : '启用'}
                              </button>
                              <button
                                onClick={() => handleDelete(u)}
                                className="rounded-lg p-1.5 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                                title="删除账号"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}

          {tab === 'sessions' && (
            <div className="rounded-2xl border border-slate-200 overflow-hidden">
              {loading ? (
                <div className="p-8 text-center text-xs text-slate-400">
                  <Loader2 className="h-4 w-4 animate-spin inline mr-1.5" /> 加载活跃会话...
                </div>
              ) : sessions.length === 0 ? (
                <div className="p-8 text-center text-xs text-slate-400">当前无活跃会话</div>
              ) : (
                <div className="divide-y divide-slate-100">
                  {sessions.map((s) => (
                    <div key={s.sessionId} className="p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-bold text-slate-900">{s.displayName || s.username}</span>
                          <span className="font-mono text-slate-500">@{s.username}</span>
                          <span
                            className={`rounded px-1.5 py-0.5 text-[10px] font-bold ${
                              s.role === 'admin' ? 'bg-indigo-100 text-indigo-800' : 'bg-slate-100 text-slate-600'
                            }`}
                          >
                            {s.role === 'admin' ? '管理员' : '学生'}
                          </span>
                          {s.isCurrent && (
                            <span className="rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] font-bold text-emerald-700">
                              本机当前
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] text-slate-500 truncate max-w-[560px]" title={s.deviceInfo}>
                          设备: {s.deviceInfo}
                        </div>
                        <div className="text-[11px] text-slate-400">
                          IP: {s.ipAddress || '未知'} · 最近活跃: {s.lastSeenAt.slice(0, 19).replace('T', ' ')} · 绝对过期: {s.expiresAt.slice(0, 16).replace('T', ' ')}
                        </div>
                      </div>
                      <button
                        onClick={() => handleRevokeSession(s.sessionId)}
                        className="shrink-0 rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-xs font-semibold text-rose-700 hover:bg-rose-100"
                      >
                        撤销会话
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {tab === 'audit' && (
            <div className="rounded-2xl border border-slate-200 overflow-hidden">
              {loading ? (
                <div className="p-8 text-center text-xs text-slate-400">
                  <Loader2 className="h-4 w-4 animate-spin inline mr-1.5" /> 加载安全审计日志...
                </div>
              ) : auditLogs.length === 0 ? (
                <div className="p-8 text-center text-xs text-slate-400">暂无安全审计记录</div>
              ) : (
                <div className="divide-y divide-slate-100 max-h-[52vh] overflow-y-auto">
                  {auditLogs.map((log) => (
                    <div key={log.id} className="p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
                      <div className="space-y-0.5 min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span
                            className={`rounded px-1.5 py-0.5 text-[10px] font-bold ${
                              log.status === 'success'
                                ? 'bg-emerald-100 text-emerald-700'
                                : log.status === 'denied'
                                  ? 'bg-rose-100 text-rose-700'
                                  : 'bg-amber-100 text-amber-800'
                            }`}
                          >
                            {log.status}
                          </span>
                          <span className="font-mono font-bold text-slate-800">{log.eventType}</span>
                          {log.actorUsername && <span className="text-slate-600">by @{log.actorUsername}</span>}
                          {log.targetUsername && <span className="text-slate-500">→ @{log.targetUsername}</span>}
                        </div>
                        <div className="text-[11px] text-slate-400 truncate">
                          IP: {log.ipAddress || 'unknown'} · {log.createdAt.slice(0, 19).replace('T', ' ')}
                        </div>
                      </div>
                      <div className="font-mono text-[10px] text-slate-500 bg-slate-50 rounded px-2 py-1 max-w-xs truncate">
                        {JSON.stringify(log.detail)}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
