import React, { useEffect, useState } from 'react';
import { X, Users, Plus, KeyRound, Loader2, Shield, UserCheck, UserX, Trash2 } from 'lucide-react';
import { api } from '../lib/api';

interface ManagedUser {
  id: string;
  username: string;
  displayName: string;
  role: 'admin' | 'student';
  isActive: boolean;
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
  const [users, setUsers] = useState<ManagedUser[]>([]);
  const [loading, setLoading] = useState(false);
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState<'student' | 'admin'>('student');
  const [creating, setCreating] = useState(false);
  const [resetTarget, setResetTarget] = useState<ManagedUser | null>(null);
  const [resetPwd, setResetPwd] = useState('');
  const [msg, setMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const load = async () => {
    setLoading(true);
    try {
      const list = await api.get<ManagedUser[]>('/api/auth/users');
      setUsers(list);
    } catch (err) {
      setMsg({ type: 'err', text: (err as Error).message });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (open) {
      setMsg(null);
      load();
    }
  }, [open]);

  if (!open) return null;

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreating(true);
    setMsg(null);
    try {
      await api.post('/api/auth/users', { username, displayName, password, role });
      setUsername('');
      setDisplayName('');
      setPassword('');
      setRole('student');
      setMsg({ type: 'ok', text: '账号已创建！新用户将共享课程资料与公共题库，个人刷题、错题与掌握率完全独立从零开始。' });
      await load();
    } catch (err) {
      setMsg({ type: 'err', text: (err as Error).message });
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
      setMsg({ type: 'ok', text: `已重置「${resetTarget.displayName} (${resetTarget.username})」的密码并刷新其登录会话。` });
      setResetTarget(null);
      setResetPwd('');
      await load();
    } catch (err) {
      setMsg({ type: 'err', text: (err as Error).message });
    }
  };

  const handleToggleActive = async (u: ManagedUser) => {
    setMsg(null);
    try {
      await api.patch(`/api/auth/users/${u.id}`, { isActive: !u.isActive });
      await load();
    } catch (err) {
      setMsg({ type: 'err', text: (err as Error).message });
    }
  };

  const handleDelete = async (u: ManagedUser) => {
    if (!confirm(`确定删除用户「${u.displayName} (${u.username})」及其全部个人学习记录？共享课程与公共题库不受影响。`)) return;
    setMsg(null);
    try {
      await api.delete(`/api/auth/users/${u.id}`);
      await load();
    } catch (err) {
      setMsg({ type: 'err', text: (err as Error).message });
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4 backdrop-blur-xs">
      <div className="w-full max-w-3xl max-h-[88vh] flex flex-col rounded-2xl border border-slate-200 bg-white shadow-2xl overflow-hidden">
        <div className="flex items-center justify-between border-b border-slate-100 px-6 py-4">
          <div className="flex items-center gap-2">
            <Users className="h-5 w-5 text-indigo-600" />
            <div>
              <h2 className="text-base font-extrabold text-slate-900">多人账号管理（仅管理员）</h2>
              <p className="text-xs text-slate-500">支持 3+ 人同时在线独立复习；共享课本/精讲/公共题库，个人进度/错题/掌握率完全隔离</p>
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
                确认重置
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

                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        onClick={() => {
                          setResetTarget(u);
                          setResetPwd('');
                        }}
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                      >
                        <KeyRound className="h-3.5 w-3.5" /> 重置密码
                      </button>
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
        </div>
      </div>
    </div>
  );
};
