import { Icon } from '../Icon';

type Tick = { name: string; value: number };

export type InterludeMember = { name: string; done: boolean };

/**
 * 幕间 · 成长结算 弹层（单机 / 联机共用，纯展示）：
 * - 待结算态：列出本幕成功使用过的技能（或“没有成功技能”），按钮「成长检定并休息」/「直接休息（跳过检定）」；
 * - 结果态：展示本次技能成长前后值（仅本人/单人完整值）与 HP/SAN/MP 休整变化，等待队友时可显示进度。
 */
export default function InterludePanel({
  sceneName, sceneNumber, final, ticks,
  characterName, playerName, result,
  busy, canSettle, saveToSheet, onSaveToSheet,
  onSettle, onContinue, continueLabel,
  waiting, waitText, canContinue,
  members, noCharacter, hostNote,
}: {
  sceneName: string;
  sceneNumber: number;
  final?: boolean;
  ticks: Tick[];
  characterName?: string;
  playerName?: string;
  result?: any | null;
  busy?: boolean;
  canSettle?: boolean;
  saveToSheet?: boolean;
  onSaveToSheet?: (v: boolean) => void;
  onSettle?: (mode: 'roll' | 'skip') => void;
  onContinue?: () => void;
  continueLabel?: string;
  waiting?: boolean;
  waitText?: string;
  canContinue?: boolean;
  members?: InterludeMember[];
  noCharacter?: boolean;
  hostNote?: string;
}) {
  const title = final ? '终幕 · 成长结算' : '幕间 · 成长结算';
  const subtitle = final
    ? `《${sceneName}》落下帷幕，调查员们从余波里缓过神来`
    : `第 ${sceneNumber} 幕《${sceneName}》落幕，调查员们获得片刻休整`;
  const who = characterName && playerName && characterName !== playerName
    ? `${characterName}（${playerName}）`
    : (characterName || playerName || '');

  const rec = result && result.recovery;
  return (
    <div className="interlude-overlay" role="presentation">
      <div className="interlude-card" role="dialog" aria-modal="true" aria-label={title}>
        <div className="interlude-eyebrow">
          <Icon name="dice" size={14} /> {final ? '终幕之后' : '幕间休整'}
        </div>
        <div className="interlude-title">{title}</div>
        <div className="interlude-sub">{subtitle}</div>

        {result ? (
          <>
            {who && <div className="interlude-character">{who}</div>}
            <div className="interlude-section">成长检定</div>
            {result.skipped ? (
              <div className="interlude-note">本次跳过了技能成长检定，只进行休整恢复。</div>
            ) : result.skills && result.skills.length ? (
              <div className="interlude-list">
                {result.skills.map((s: any) => (
                  <div className="interlude-row" key={s.name}>
                    <span className="interlude-skill">{s.name}</span>
                    <span className="interlude-roll">d100={s.roll}</span>
                    <span className="interlude-nums">{s.from} → {s.to}</span>
                    <span className={'interlude-tag' + (s.improved ? ' up' : '')}>{s.improved ? `成长 +${s.gain}` : '未成长'}</span>
                  </div>
                ))}
              </div>
            ) : (
              <div className="interlude-note">本幕没有成功使用过的技能，没有技能成长。</div>
            )}

            {rec && (
              <>
                <div className="interlude-section">休整恢复</div>
                <div className="interlude-list">
                  <div className="interlude-row">
                    <span className="interlude-skill">HP</span>
                    <span className="interlude-nums">
                      {rec.hp.blocked ? `${rec.hp.before}（重伤，需先接受治疗）` : `${rec.hp.before} → ${rec.hp.after}（+${rec.hp.gain}）`}
                    </span>
                  </div>
                  <div className="interlude-row">
                    <span className="interlude-skill">SAN</span>
                    <span className="interlude-nums">{rec.san.before} → {rec.san.after}（+{rec.san.gain}）</span>
                  </div>
                  <div className="interlude-row">
                    <span className="interlude-skill">MP</span>
                    <span className="interlude-nums">{rec.mp.before} → {rec.mp.after}（回满）</span>
                  </div>
                </div>
              </>
            )}
          </>
        ) : (
          <>
            {noCharacter ? (
              <div className="interlude-note">
                {hostNote || '你以守密人身份主持本次幕间，等待调查员们各自完成成长结算。'}
              </div>
            ) : (
              <>
                {who && <div className="interlude-character">{who}</div>}
                <div className="interlude-section">本幕成功使用过的技能</div>
                {ticks && ticks.length ? (
                  <div className="interlude-ticks">
                    {ticks.map((t) => (
                      <span className="interlude-tick" key={t.name}>{t.name} <em>{t.value}</em></span>
                    ))}
                  </div>
                ) : (
                  <div className="interlude-note">本幕没有成功使用过的技能，可直接休整（无技能成长）。</div>
                )}
                <div className="interlude-hint">成长检定：d100 大于当前技能值（或大于 95）则成长 1d10，上限 99。休整：HP +1d3、SAN +1d3、MP 回满。</div>
                {typeof onSaveToSheet === 'function' && (
                  <label className="interlude-check">
                    <input type="checkbox" checked={saveToSheet !== false} onChange={(e) => onSaveToSheet(e.target.checked)} />
                    <span>同时写回我的角色卡（技能 / HP / SAN / MP）</span>
                  </label>
                )}
              </>
            )}
          </>
        )}

        {members && members.length > 0 && (
          <div className="interlude-members">
            {members.map((m, i) => (
              <span className={'interlude-member' + (m.done ? ' done' : '')} key={i}>
                {m.name}{m.done ? ' 已结算' : ' 待结算'}
              </span>
            ))}
          </div>
        )}

        <div className="interlude-actions">
          {result ? (
            <button
              type="button"
              className="btn primary"
              onClick={onContinue}
              disabled={!!waiting || canContinue === false || busy}
            >
              {continueLabel || '继续'}
            </button>
          ) : canSettle ? (
            <>
              <button type="button" className="btn primary" onClick={() => onSettle && onSettle('roll')} disabled={!!busy}>
                <Icon name="dice" /> {busy ? '正在结算…' : '成长检定并休息'}
              </button>
              <button type="button" className="btn ghost" onClick={() => onSettle && onSettle('skip')} disabled={!!busy}>
                直接休息（跳过检定）
              </button>
            </>
          ) : null}
        </div>
        {waiting && waitText && <div className="interlude-wait">{waitText}</div>}
      </div>
    </div>
  );
}
