import { Icon } from '../Icon';

/**
 * 每回合行动选项：主按钮点击 = 直接作为本轮行动发送；右侧小铅笔按钮 = 只填入输入框供修改。
 * 纯展示组件，不直接调用 IPC / WebSocket。
 */
export default function OptionChips({
  options, disabled, onPick, onEdit,
}: {
  options: string[];
  disabled?: boolean;
  onPick: (text: string) => void;
  onEdit: (text: string) => void;
}) {
  if (!options || !options.length) return null;
  return (
    <div className="chips option-chips" role="group" aria-label="可尝试的行动选项">
      {options.map((s, i) => (
        <div className="option-item" key={i}>
          <button
            type="button"
            className="option-btn"
            disabled={!!disabled}
            onClick={() => onPick(s)}
            title="点击直接作为本轮行动发送（也可用右侧铅笔修改）"
          >
            {s}
          </button>
          <button
            type="button"
            className="option-edit"
            disabled={!!disabled}
            onClick={() => onEdit(s)}
            title="填入输入框后修改"
            aria-label="填入输入框修改"
          >
            <Icon name="edit" size={13} />
          </button>
        </div>
      ))}
    </div>
  );
}
