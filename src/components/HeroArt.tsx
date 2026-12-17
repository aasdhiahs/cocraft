/** 首页插画：台灯下的夜读（纯色块 + 细线条，哑光、无发光） */
export function HeroArt() {
  return (
    <svg className="hero-svg" viewBox="0 0 380 340" role="img" aria-label="台灯下的夜读">
      <circle cx="190" cy="172" r="150" fill="#2E251E" />
      <circle cx="190" cy="172" r="150" fill="none" stroke="#40342A" strokeWidth="1.5" />

      {/* 灯光（低透明色块，无模糊无发光） */}
      <polygon points="190,146 240,160 268,282 84,282" fill="#F4A261" opacity="0.10" />
      <polygon points="200,148 228,156 246,268 140,268" fill="#F4A261" opacity="0.08" />

      {/* 装饰小点 */}
      <circle cx="92" cy="92" r="4" fill="#9DB46A" />
      <circle cx="116" cy="74" r="2.5" fill="#9DB46A" opacity="0.8" />
      <circle cx="308" cy="96" r="3" fill="#B9A58F" opacity="0.7" />
      <circle cx="72" cy="150" r="2.4" fill="#B9A58F" opacity="0.55" />

      {/* 台灯：底座 / 灯杆 / 灯颈 / 灯罩 / 灯泡 */}
      <rect x="252" y="286" width="64" height="10" rx="5" fill="#40342A" />
      <path d="M284 286 L284 176" stroke="#B9A58F" strokeWidth="6" strokeLinecap="round" />
      <path d="M284 176 C 284 138 258 118 224 116" fill="none" stroke="#B9A58F" strokeWidth="6" strokeLinecap="round" />
      <circle cx="284" cy="176" r="7" fill="#9DB46A" />
      <g transform="rotate(24 214 124)">
        <path d="M196 96 L234 96 L250 142 L180 142 Z" fill="#F2E5D3" />
        <path d="M180 142 L250 142 L246 152 L184 152 Z" fill="#B9A58F" />
      </g>
      <ellipse cx="196" cy="150" rx="9" ry="9" fill="#F4A261" opacity="0.95" />

      {/* 桌面 */}
      <rect x="48" y="294" width="284" height="5" rx="2.5" fill="#40342A" />

      {/* 摊开的书 */}
      <path d="M60 292 C 84 284 116 284 140 292 L140 296 L60 296 Z" fill="#40342A" />
      <path d="M74 286 C 94 274 122 274 140 284 L140 290 C 122 280 94 280 74 292 Z" fill="#B9A58F" opacity="0.5" />
      <path d="M140 240 C 122 230 98 230 78 238 L78 280 C 98 272 122 272 140 282 Z" fill="#F2E5D3" />
      <path d="M140 240 C 158 230 182 230 202 238 L202 280 C 182 272 158 272 140 282 Z" fill="#EDDCC6" />
      <path d="M140 240 L140 282" stroke="#B9A58F" strokeWidth="2" />
      <g stroke="#B9A58F" strokeWidth="2" opacity="0.55" strokeLinecap="round">
        <path d="M90 248 L128 246" /><path d="M90 258 L128 256" /><path d="M90 268 L118 266" />
        <path d="M152 246 L190 248" /><path d="M152 256 L190 258" /><path d="M152 266 L180 268" />
      </g>

      {/* 茶杯 */}
      <path d="M250 262 C 276 262 276 286 252 286" fill="none" stroke="#9DB46A" strokeWidth="4" strokeLinecap="round" />
      <rect x="226" y="252" width="34" height="36" rx="9" fill="#3A2E25" stroke="#40342A" strokeWidth="1.5" />
      <path d="M236 242 C 232 234 240 230 236 222" fill="none" stroke="#B9A58F" strokeWidth="2.5" strokeLinecap="round" opacity="0.7" />
      <path d="M247 240 C 243 232 251 228 247 220" fill="none" stroke="#B9A58F" strokeWidth="2.5" strokeLinecap="round" opacity="0.5" />
    </svg>
  );
}
