import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { PageHead, Section, ErrorState } from '../../components/ui';
import { useCreateDraft, usePublisherSource } from '../../lib/queries';
import { ApiError } from '../../lib/api';
import { useToast } from '../../components/toast';
import type { PublisherFile } from '../../lib/types';

const PERMISSION_KINDS = ['filesystem', 'network', 'tool', 'scope', 'browser', 'model'];
const PERMISSION_LEVELS = ['read', 'write', 'call', 'execute'];
const VISIBILITIES = ['company', 'team', 'person'];

interface SkillRow {
  name: string;
  title: string;
  description: string;
  content: string;
}

interface PermissionRow {
  kind: string;
  level: string;
  target: string;
  reason: string;
  scope: string;
}

interface RuntimeRow {
  runtime: string;
  version_range: string;
  os: string;
}

function safeSegment(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[.-]+|[.-]+$/g, '');
}

function str(value: unknown): string {
  if (value === null || value === undefined) return '';
  return typeof value === 'string' ? value : String(value);
}

/** 0.3.0 → 0.3.1；非三段语义版本号原样返回。 */
function bumpPatch(version: string): string {
  const match = /^(\d+)\.(\d+)\.(\d+)(.*)$/.exec(version.trim());
  if (!match) return version;
  return `${match[1]}.${match[2]}.${Number(match[3]) + 1}${match[4] ?? ''}`;
}

function emptySkill(): SkillRow {
  return { name: '', title: '', description: '', content: '# 技能说明\n\n' };
}

function emptyPermission(): PermissionRow {
  return { kind: 'filesystem', level: 'read', target: '', reason: '', scope: '' };
}

function emptyRuntime(): RuntimeRow {
  return { runtime: '', version_range: '*', os: 'windows,macos,linux' };
}

export function PublisherNew() {
  const navigate = useNavigate();
  const toast = useToast();
  const [params] = useSearchParams();

  const [capabilityKey, setCapabilityKey] = useState(params.get('capability') ?? '');
  const fromVersion = params.get('from');
  const sourceEnabled = Boolean(capabilityKey && fromVersion);
  const source = usePublisherSource(capabilityKey, fromVersion, sourceEnabled);

  const [version, setVersion] = useState(params.get('version') ?? '0.1.0');
  const [description, setDescription] = useState('');
  const [category, setCategory] = useState('');
  const [publisher, setPublisher] = useState('');
  const [visibility, setVisibility] = useState('company');
  const [team, setTeam] = useState('');
  const [entrySkill, setEntrySkill] = useState('');
  const [releaseNotes, setReleaseNotes] = useState('');

  const [skills, setSkills] = useState<SkillRow[]>([emptySkill()]);
  const [instructionsText, setInstructionsText] = useState('# 使用说明\n\n');
  const [checklistText, setChecklistText] = useState('- [ ] 完成一次真实运行并留存证据\n');
  const [permissions, setPermissions] = useState<PermissionRow[]>([emptyPermission()]);
  const [runtimes, setRuntimes] = useState<RuntimeRow[]>([emptyRuntime()]);
  const [formError, setFormError] = useState<string | null>(null);
  const prefilled = useRef(false);

  const create = useCreateDraft(capabilityKey.trim());

  useEffect(() => {
    if (!sourceEnabled || !source.data || prefilled.current) return;
    const manifest = (source.data.manifest ?? {}) as Record<string, unknown>;
    const files = Array.isArray(source.data.files) ? source.data.files : [];
    const byPath = (path: string) => files.find((file) => file.path === path)?.content ?? '';

    setDescription(str(manifest.description));
    setCategory(str(manifest.category));
    setPublisher(str(manifest.publisher));
    setVisibility(str(manifest.visibility) || 'company');
    setTeam(str(manifest.team));
    setEntrySkill(str(manifest.entry_skill));
    setReleaseNotes(str(manifest.release_notes));

    const sourceSkills = Array.isArray(manifest.skills) ? manifest.skills : [];
    setSkills(
      sourceSkills.length
        ? sourceSkills.map((item) => {
            const skill = item as Record<string, unknown>;
            const path = str(skill.path);
            return {
              name: str(skill.name),
              title: str(skill.title),
              description: str(skill.description),
              content: byPath(path),
            };
          })
        : [emptySkill()],
    );

    setInstructionsText(byPath(str(manifest.instructions) || 'instructions.md'));
    setChecklistText(byPath(str(manifest.checklist) || 'checklists/acceptance.md'));

    const sourcePermissions = Array.isArray(manifest.required_permissions) ? manifest.required_permissions : [];
    setPermissions(
      sourcePermissions.length
        ? sourcePermissions.map((item) => {
            const perm = item as Record<string, unknown>;
            return {
              kind: str(perm.kind) || 'filesystem',
              level: str(perm.level) || 'read',
              target: str(perm.target),
              reason: str(perm.reason),
              scope: str(perm.scope),
            };
          })
        : [emptyPermission()],
    );

    const sourceRuntimes = Array.isArray(manifest.runtime_compatibility) ? manifest.runtime_compatibility : [];
    setRuntimes(
      sourceRuntimes.length
        ? sourceRuntimes.map((item) => {
            const runtime = item as Record<string, unknown>;
            const os = Array.isArray(runtime.os) ? runtime.os.map(str).join(', ') : str(runtime.os);
            return {
              runtime: str(runtime.runtime),
              version_range: str(runtime.version_range) || '*',
              os,
            };
          })
        : [emptyRuntime()],
    );

    setVersion(bumpPatch(source.data.version));
    prefilled.current = true;
  }, [sourceEnabled, source.data]);

  const skillPaths = useMemo(
    () => skills.map((skill) => `skills/${safeSegment(skill.name) || 'skill'}/SKILL.md`),
    [skills],
  );

  const patchSkill = (index: number, patch: Partial<SkillRow>) => {
    setSkills((rows) => rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  };

  const patchPermission = (index: number, patch: Partial<PermissionRow>) => {
    setPermissions((rows) => rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  };

  const patchRuntime = (index: number, patch: Partial<RuntimeRow>) => {
    setRuntimes((rows) => rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  };

  const validateForm = (): string | null => {
    const key = capabilityKey.trim();
    if (!/^[a-z0-9][a-z0-9._-]{0,79}$/.test(key)) return '能力标识只能是小写字母/数字/点/下划线/中划线。';
    if (!/^[0-9]+(?:\.[0-9]+){0,3}(?:-[0-9a-z.-]+)?$/i.test(version.trim())) return '版本号需形如 1.2.3 或 1.2.3-beta.1。';
    if (!description.trim()) return '用途说明（description）必填。';
    if (visibility === 'team' && !team.trim()) return 'visibility=team 时必须填写团队（team）。';
    const validSkills = skills.filter((skill) => skill.name.trim());
    if (validSkills.length === 0) return '至少需要一个技能，并填写技能名。';
    for (const skill of validSkills) {
      if (!safeSegment(skill.name)) return `技能名 ${skill.name} 无法生成安全路径，请更换。`;
      if (!skill.content.trim()) return `技能 ${skill.name} 的文件内容不能为空。`;
    }
    if (entrySkill.trim() && !validSkills.some((skill) => skill.name.trim() === entrySkill.trim())) {
      return `入口技能 ${entrySkill} 不在技能列表中。`;
    }
    for (const permission of permissions) {
      if (permission.target.trim() && permission.kind === 'scope' && !permission.scope.trim()) {
        return 'kind=scope 的权限必须填写 scope。';
      }
    }
    return null;
  };

  const assemble = () => {
    const key = capabilityKey.trim();
    const skillEntries = skills
      .filter((skill) => skill.name.trim())
      .map((skill) => ({
        name: skill.name.trim(),
        title: skill.title.trim() || skill.name.trim(),
        description: skill.description.trim(),
        path: `skills/${safeSegment(skill.name)}/SKILL.md`,
        content: skill.content,
      }));

    const manifest: Record<string, unknown> = {
      name: key,
      description: description.trim(),
      category: category.trim(),
      publisher: publisher.trim(),
      visibility,
      entry_skill: entrySkill.trim(),
      release_notes: releaseNotes.trim(),
      skills: skillEntries.map((skill) => ({
        name: skill.name,
        title: skill.title,
        description: skill.description,
        path: skill.path,
      })),
      instructions: 'instructions.md',
      checklist: 'checklists/acceptance.md',
      required_permissions: permissions.map((permission) => ({
        kind: permission.kind,
        level: permission.level,
        target: permission.target.trim(),
        reason: permission.reason.trim(),
        scope: permission.kind === 'scope' ? permission.scope.trim() : null,
      })),
      runtime_compatibility: runtimes.map((runtime) => ({
        runtime: runtime.runtime.trim(),
        version_range: runtime.version_range.trim() || '*',
        os: runtime.os.split(/[,，\s]+/).filter(Boolean),
      })),
      verification_requirements: [
        { key: 'structure', label: '能力包结构检查', type: 'structure', required: true },
        { key: 'manifest', label: 'Manifest 字段检查', type: 'manifest', required: true },
        { key: 'real_run', label: '本地真实运行验证', type: 'real_run', required: true },
      ],
    };
    if (visibility === 'team') {
      manifest.team = team.trim();
    }

    const files: PublisherFile[] = [
      { path: 'instructions.md', content: instructionsText },
      { path: 'checklists/acceptance.md', content: checklistText },
      ...skillEntries.map((skill) => ({ path: skill.path, content: skill.content })),
    ];

    return { manifest, files };
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setFormError(null);
    const invalid = validateForm();
    if (invalid) {
      setFormError(invalid);
      return;
    }
    const assembled = assemble();
    try {
      const draft = await create.mutateAsync({
        version: version.trim(),
        manifest: assembled.manifest,
        files: assembled.files,
        note: releaseNotes.trim(),
      });
      toast.push(`草稿 ${draft.version} 已创建，进入编辑器继续完善。`, 'ok', '草稿已创建');
      navigate(`/publisher/drafts/${draft.id}`);
    } catch (error) {
      setFormError(error instanceof ApiError ? `${error.status} / ${error.code}：${error.message}` : '创建草稿失败');
    }
  };

  return (
    <>
      <PageHead
        crumb={[{ label: 'System 8' }, { label: '发布者工作台', to: '/publisher' }, { label: '新建草稿' }]}
        title="新建能力草稿"
        lede="路径按技能名自动生成；提交后落为草稿，再校验、发布。"      />

      {sourceEnabled && source.isLoading && (
        <div className="notice" style={{ marginBottom: 16 }}>正在读取源版本 v{fromVersion} 的清单与文件…</div>
      )}
      {sourceEnabled && source.isError && (
        <div className="stack" style={{ marginBottom: 16 }}>
          <ErrorState error={source.error} retry={() => source.refetch()} />
          <div className="notice">源版本读取失败，前端不会伪造任何源数据；下方仍可从空白表单新建草稿。</div>
        </div>
      )}
      {source.data && (
        <div className="notice accent" style={{ marginBottom: 16 }}>
          从 v{source.data.version} 克隆，提交后生成新的草稿。
        </div>
      )}

      <form onSubmit={submit}>
        <Section index="01" title="基本信息">
          <div className="search-line" style={{ gridTemplateColumns: '180px 140px 1fr' }}>
            <div className="field">
              <label className="field-label" htmlFor="new-key">能力标识 *</label>
              <input id="new-key" className="input mono" value={capabilityKey} onChange={(e) => setCapabilityKey(e.target.value)} placeholder="如 solo-to-team" />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="new-version">版本 *</label>
              <input id="new-version" className="input mono" value={version} onChange={(e) => setVersion(e.target.value)} placeholder="0.1.0" />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="new-publisher">发布者</label>
              <input id="new-publisher" className="input" value={publisher} onChange={(e) => setPublisher(e.target.value)} placeholder="团队或负责人" />
            </div>
          </div>
          <div className="field" style={{ marginTop: 12 }}>
            <label className="field-label" htmlFor="new-desc">用途说明 description *</label>
            <textarea id="new-desc" className="textarea" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="这个能力解决什么问题、适合谁用" />
          </div>
          <div className="search-line" style={{ gridTemplateColumns: '180px 160px 160px 1fr', marginTop: 12 }}>
            <div className="field">
              <label className="field-label" htmlFor="new-category">类别</label>
              <input id="new-category" className="input" value={category} onChange={(e) => setCategory(e.target.value)} placeholder="如 协作方法" />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="new-visibility">可见性</label>
              <select id="new-visibility" className="select" value={visibility} onChange={(e) => setVisibility(e.target.value)}>
                {VISIBILITIES.map((item) => <option key={item} value={item}>{item}</option>)}
              </select>
            </div>
            <div className="field">
              <label className="field-label" htmlFor="new-team">团队 {visibility === 'team' ? '*' : ''}</label>
              <input id="new-team" className="input" value={team} onChange={(e) => setTeam(e.target.value)} disabled={visibility !== 'team'} placeholder="visibility=team 时必填" />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="new-entry">入口技能</label>
              <input id="new-entry" className="input mono" value={entrySkill} onChange={(e) => setEntrySkill(e.target.value)} placeholder="留空则默认第一个技能" />
            </div>
          </div>
          <div className="field" style={{ marginTop: 12 }}>
            <label className="field-label" htmlFor="new-notes">release_notes 发布说明</label>
            <input id="new-notes" className="input" value={releaseNotes} onChange={(e) => setReleaseNotes(e.target.value)} placeholder="本次草稿相对上一版改了什么（可选）" />
          </div>
        </Section>

        <Section index="02" title="技能" note={`${skills.length} 项 · 路径自动生成`}>
          <div className="stack-lg">
            {skills.map((skill, index) => (
              <div className="card" key={index}>
                <div className="card-head">
                  <span className="card-title">技能 {index + 1}</span>
                  <button
                    type="button"
                    className="btn btn-sm btn-quiet"
                    disabled={skills.length <= 1}
                    onClick={() => setSkills((rows) => rows.filter((_, i) => i !== index))}
                  >移除技能</button>
                </div>
                <div className="search-line" style={{ gridTemplateColumns: '180px 1fr 1fr' }}>
                  <div className="field">
                    <label className="field-label">技能名 *</label>
                    <input className="input mono" value={skill.name} onChange={(e) => patchSkill(index, { name: e.target.value })} placeholder="如 dispatch-accept" />
                  </div>
                  <div className="field">
                    <label className="field-label">标题</label>
                    <input className="input" value={skill.title} onChange={(e) => patchSkill(index, { title: e.target.value })} />
                  </div>
                  <div className="field">
                    <label className="field-label">自动路径</label>
                    <input className="input mono" value={skillPaths[index]} readOnly />
                  </div>
                </div>
                <div className="field" style={{ marginTop: 10 }}>
                  <label className="field-label">技能说明</label>
                  <input className="input" value={skill.description} onChange={(e) => patchSkill(index, { description: e.target.value })} />
                </div>
                <div className="field" style={{ marginTop: 10 }}>
                  <label className="field-label">SKILL.md 内容</label>
                  <textarea className="textarea mono" style={{ minHeight: 120 }} value={skill.content} onChange={(e) => patchSkill(index, { content: e.target.value })} />
                </div>
              </div>
            ))}
            <div>
              <button type="button" className="btn btn-sm" onClick={() => setSkills((rows) => [...rows, emptySkill()])}>添加技能</button>
            </div>
          </div>
        </Section>

        <Section index="03" title="使用说明与验收清单">
          <div className="stack-lg">
            <div className="field">
              <label className="field-label" htmlFor="new-instructions">instructions.md 内容</label>
              <textarea id="new-instructions" className="textarea mono" style={{ minHeight: 120 }} value={instructionsText} onChange={(e) => setInstructionsText(e.target.value)} />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="new-checklist">checklists/acceptance.md 内容</label>
              <textarea id="new-checklist" className="textarea mono" style={{ minHeight: 90 }} value={checklistText} onChange={(e) => setChecklistText(e.target.value)} />
            </div>
          </div>
        </Section>

        <Section index="04" title="权限项" note="至少可增删一条 kind / level / target / reason / scope">
          <div className="stack-lg">
            {permissions.map((permission, index) => (
              <div className="card" key={index}>
                <div className="card-head">
                  <span className="card-title">权限 {index + 1}</span>
                  <button
                    type="button"
                    className="btn btn-sm btn-quiet"
                    disabled={permissions.length <= 1}
                    onClick={() => setPermissions((rows) => rows.filter((_, i) => i !== index))}
                  >移除权限</button>
                </div>
                <div className="search-line" style={{ gridTemplateColumns: '140px 120px 1fr 1fr 140px' }}>
                  <div className="field">
                    <label className="field-label">类型 kind</label>
                    <select className="select" value={permission.kind} onChange={(e) => patchPermission(index, { kind: e.target.value })}>
                      {PERMISSION_KINDS.map((item) => <option key={item} value={item}>{item}</option>)}
                    </select>
                  </div>
                  <div className="field">
                    <label className="field-label">级别 level</label>
                    <select className="select" value={permission.level} onChange={(e) => patchPermission(index, { level: e.target.value })}>
                      {PERMISSION_LEVELS.map((item) => <option key={item} value={item}>{item}</option>)}
                    </select>
                  </div>
                  <div className="field">
                    <label className="field-label">对象 target *</label>
                    <input className="input" value={permission.target} onChange={(e) => patchPermission(index, { target: e.target.value })} placeholder="作用对象" />
                  </div>
                  <div className="field">
                    <label className="field-label">理由 reason</label>
                    <input className="input" value={permission.reason} onChange={(e) => patchPermission(index, { reason: e.target.value })} />
                  </div>
                  <div className="field">
                    <label className="field-label">scope {permission.kind === 'scope' ? '*' : ''}</label>
                    <input className="input mono" value={permission.scope} onChange={(e) => patchPermission(index, { scope: e.target.value })} disabled={permission.kind !== 'scope'} />
                  </div>
                </div>
              </div>
            ))}
            <div>
              <button type="button" className="btn btn-sm" onClick={() => setPermissions((rows) => [...rows, emptyPermission()])}>添加权限项</button>
            </div>
          </div>
        </Section>

        <Section index="05" title="Runtime 项" note="runtime / version_range / os">
          <div className="stack-lg">
            {runtimes.map((runtime, index) => (
              <div className="card" key={index}>
                <div className="card-head">
                  <span className="card-title">Runtime {index + 1}</span>
                  <button
                    type="button"
                    className="btn btn-sm btn-quiet"
                    disabled={runtimes.length <= 1}
                    onClick={() => setRuntimes((rows) => rows.filter((_, i) => i !== index))}
                  >移除 Runtime</button>
                </div>
                <div className="search-line" style={{ gridTemplateColumns: '180px 180px 1fr' }}>
                  <div className="field">
                    <label className="field-label">runtime</label>
                    <input className="input mono" value={runtime.runtime} onChange={(e) => patchRuntime(index, { runtime: e.target.value })} placeholder="如 claude-code" />
                  </div>
                  <div className="field">
                    <label className="field-label">version_range</label>
                    <input className="input mono" value={runtime.version_range} onChange={(e) => patchRuntime(index, { version_range: e.target.value })} placeholder=">=1.0.0" />
                  </div>
                  <div className="field">
                    <label className="field-label">os（逗号分隔）</label>
                    <input className="input" value={runtime.os} onChange={(e) => patchRuntime(index, { os: e.target.value })} placeholder="windows,macos,linux" />
                  </div>
                </div>
              </div>
            ))}
            <div>
              <button type="button" className="btn btn-sm" onClick={() => setRuntimes((rows) => [...rows, emptyRuntime()])}>添加 Runtime</button>
            </div>
          </div>
        </Section>

        {formError && (
          <div className="error-box" role="alert" style={{ marginTop: 16 }}>
            <div className="error-title">提交失败</div>
            <div className="error-body">{formError}</div>
          </div>
        )}

        <div className="row wrap" style={{ marginTop: 18, gap: 10 }}>
          <button type="submit" className="btn btn-primary" disabled={create.isPending}>
            {create.isPending ? '创建中…' : '创建草稿并进入编辑器'}
          </button>
          <Link className="btn btn-quiet" to="/publisher">返回工作台</Link>
        </div>
      </form>
    </>
  );
}
