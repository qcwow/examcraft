import React, { useState } from 'react';
import { X, BookPlus, Loader2, Lock, Globe, Building2, KeyRound } from 'lucide-react';
import { courseApi } from '../features/course/api';
import type { Course, CourseVisibility } from '../types';

interface CourseModalProps {
  open: boolean;
  isAdmin?: boolean;
  defaultSchool?: string;
  defaultMajor?: string;
  onClose: () => void;
  onCreated: (course: Course) => void;
}

const CATEGORIES = ['专业核心', '计算机与软件', '数学与理工', '公共思政', '经管文法', '外语通识', '其他'];

export const CourseModal: React.FC<CourseModalProps> = ({
  open,
  isAdmin = false,
  defaultSchool = '',
  defaultMajor = '',
  onClose,
  onCreated,
}) => {
  const [name, setName] = useState('');
  const [school, setSchool] = useState(defaultSchool);
  const [major, setMajor] = useState(defaultMajor);
  const [semester, setSemester] = useState('2026-2027学年第一学期');
  const [textbookName, setTextbookName] = useState('');
  const [textbookEdition, setTextbookEdition] = useState('');
  const [instructor, setInstructor] = useState('');
  const [category, setCategory] = useState('专业核心');
  const [visibility, setVisibility] = useState<CourseVisibility>(isAdmin ? 'public' : 'private');
  const [examDate, setExamDate] = useState('');
  const [description, setDescription] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  if (!open) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      setError('请输入课程名称');
      return;
    }
    setSaving(true);
    setError('');
    try {
      const created = await courseApi.create({
        name,
        school,
        major,
        semester,
        textbookName,
        textbookEdition,
        instructor,
        category,
        visibility,
        examDate,
        description,
      });
      setName('');
      setTextbookName('');
      setTextbookEdition('');
      setInstructor('');
      setExamDate('');
      setDescription('');
      onCreated(created);
      onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const visibilityOptions: Array<{ id: CourseVisibility; label: string; desc: string; icon: React.ReactNode }> = isAdmin
    ? [
        { id: 'public', label: '公共课程', desc: '全平台用户可加入书架', icon: <Globe className="h-3.5 w-3.5" /> },
        { id: 'school', label: '学校课程', desc: '同校或授权成员可见', icon: <Building2 className="h-3.5 w-3.5" /> },
        { id: 'invite', label: '邀请课程', desc: '通过邀请码加入', icon: <KeyRound className="h-3.5 w-3.5" /> },
        { id: 'private', label: '私人课程', desc: '仅创建者本人可见', icon: <Lock className="h-3.5 w-3.5" /> },
      ]
    : [
        { id: 'private', label: '私人课程', desc: '仅自己可见，可随时申请发布至图书馆', icon: <Lock className="h-3.5 w-3.5" /> },
        { id: 'invite', label: '邀请课程', desc: '自动生成邀请码，同学凭码加入', icon: <KeyRound className="h-3.5 w-3.5" /> },
      ];

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 backdrop-blur-xs p-4 overflow-y-auto">
      <div className="w-full max-w-2xl rounded-2xl bg-white shadow-2xl border border-slate-200 overflow-hidden my-auto">
        <div className="flex items-center justify-between border-b border-slate-100 px-6 py-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-indigo-50 text-indigo-600">
              <BookPlus className="h-5 w-5" />
            </div>
            <div>
              <h2 className="text-base font-bold text-slate-900">{isAdmin ? '新建课程资源包' : '创建我的专属课程'}</h2>
              <p className="text-[11px] text-slate-400">支持多学校、多教材版本共存；创建后自动加入你的个人复习书架</p>
            </div>
          </div>
          <button onClick={onClose} className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100">
            <X className="h-5 w-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-6 space-y-4 max-h-[80vh] overflow-y-auto">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
            <div className="sm:col-span-2">
              <label className="block text-xs font-semibold text-slate-700 mb-1">课程名称 *</label>
              <input
                type="text"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如：计算机网络、数据结构、高等数学（上）、线性代数"
                className="w-full rounded-xl border border-slate-300 px-3.5 py-2 text-sm focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-100"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">所属学校</label>
              <input
                type="text"
                value={school}
                onChange={(e) => setSchool(e.target.value)}
                placeholder="例如：XX大学 / 本校名称"
                className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm focus:border-indigo-500 focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">所属专业 / 学院</label>
              <input
                type="text"
                value={major}
                onChange={(e) => setMajor(e.target.value)}
                placeholder="例如：计算机科学与技术 / 软件工程"
                className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm focus:border-indigo-500 focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">学期</label>
              <input
                type="text"
                value={semester}
                onChange={(e) => setSemester(e.target.value)}
                placeholder="例如：2026-2027-1"
                className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm focus:border-indigo-500 focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">课程分类</label>
              <select
                value={category}
                onChange={(e) => setCategory(e.target.value)}
                className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm bg-white focus:border-indigo-500 focus:outline-none"
              >
                {CATEGORIES.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">教材名称</label>
              <input
                type="text"
                value={textbookName}
                onChange={(e) => setTextbookName(e.target.value)}
                placeholder="例如：计算机网络（谢希仁）"
                className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm focus:border-indigo-500 focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">教材版本 / 任课老师（选填）</label>
              <div className="grid grid-cols-2 gap-2">
                <input
                  type="text"
                  value={textbookEdition}
                  onChange={(e) => setTextbookEdition(e.target.value)}
                  placeholder="如：第8版"
                  className="w-full rounded-xl border border-slate-300 px-2.5 py-2 text-sm focus:border-indigo-500 focus:outline-none"
                />
                <input
                  type="text"
                  value={instructor}
                  onChange={(e) => setInstructor(e.target.value)}
                  placeholder="任课老师"
                  className="w-full rounded-xl border border-slate-300 px-2.5 py-2 text-sm focus:border-indigo-500 focus:outline-none"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">考试日期（可选，用于倒计时）</label>
              <input
                type="date"
                value={examDate}
                onChange={(e) => setExamDate(e.target.value)}
                className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm focus:border-indigo-500 focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">可见范围</label>
              <div className="grid grid-cols-2 gap-1.5">
                {visibilityOptions.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setVisibility(opt.id)}
                    className={`flex items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-left text-xs transition ${
                      visibility === opt.id
                        ? 'border-indigo-500 bg-indigo-50 text-indigo-700 font-semibold'
                        : 'border-slate-200 text-slate-600 hover:bg-slate-50'
                    }`}
                    title={opt.desc}
                  >
                    {opt.icon}
                    <span className="truncate">{opt.label}</span>
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">课程介绍 / 考试范围说明（可选）</label>
            <textarea
              rows={2}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="例如：闭卷考试，第1-6章为主，含选择/填空/计算大题"
              className="w-full rounded-xl border border-slate-300 px-3.5 py-2 text-sm focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-100"
            />
          </div>

          {error && <div className="rounded-lg bg-rose-50 px-3 py-2 text-xs text-rose-700">{error}</div>}

          <div className="flex justify-end gap-2.5 pt-2 border-t border-slate-100">
            <button type="button" onClick={onClose} className="rounded-xl px-4 py-2 text-sm font-medium text-slate-600 hover:bg-slate-100">
              取消
            </button>
            <button
              type="submit"
              disabled={saving}
              className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-5 py-2 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
            >
              {saving && <Loader2 className="h-4 w-4 animate-spin" />}
              创建并加入书架
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
