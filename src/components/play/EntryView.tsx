import { Icon } from '../Icon';

export default function EntryView({ e, typing }: { e: any; typing?: any }) {
  const isTyping = typing && typing.id === e.id;
  const text = isTyping ? typing.full.slice(0, typing.shown) : e.text;
  const caret = isTyping && typing.shown < typing.full.length ? <span className="caret" /> : null;

  if (e.type === 'player' || e.type === 'action') {
    const who = e.meta && e.meta.name ? e.meta.name : '你';
    return (
      <div className="entry entry-player">
        <div className="player-bubble">
          <span className="player-role">{who}</span>
          <p>{e.text}</p>
        </div>
      </div>
    );
  }
  if (e.type === 'chat') {
    return (
      <div className="entry entry-chat">
        <div className="chat-bubble">
          <span className="chat-name">{e.meta && e.meta.name ? e.meta.name : '玩家'}</span>
          <span className="chat-text">{e.text}</span>
        </div>
      </div>
    );
  }
  if (e.type === 'gm') {
    const cls = 'entry entry-gm' + (e.meta?.sceneIntro ? ' scene-intro' : '') + (e.meta?.ending ? ' ending-block' : '');
    return (
      <div className={cls}>
        <p className="gm-text">{text}{caret}</p>
        {e.meta?.ending && <div className="ending-mark">— 终 —</div>}
      </div>
    );
  }
  if (e.type === 'check' || e.type === 'dice') {
    const lv = e.meta?.level || 'dice';
    const badge = e.meta?.kind === 'skill' && e.meta?.levelLabel ? e.meta.levelLabel : null;
    return (
      <div className={'entry entry-check lv-' + lv}>
        <span className="check-ico"><Icon name="dice" size={14} /></span>
        <span className="check-text">{e.text}</span>
        {badge && <span className={'check-badge lv-' + lv}>{badge}</span>}
      </div>
    );
  }
  if (e.type === 'clue') {
    return (
      <div className="entry entry-clue">
        <div className="clue-kicker">发现线索{e.meta?.name ? ' · ' + e.meta.name : ''}</div>
        <p>{e.text}</p>
      </div>
    );
  }
  if (e.type === 'item') {
    return (
      <div className="entry entry-item">
        <div className="item-kicker">手头物件</div>
        <p>{e.text}</p>
      </div>
    );
  }
  return <div className="entry entry-system">{e.text}</div>;
}
