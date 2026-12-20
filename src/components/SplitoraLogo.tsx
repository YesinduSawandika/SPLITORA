/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

interface SplitoraLogoProps {
  className?: string;
}

export function SplitoraLogo({ className = 'w-8 h-8' }: SplitoraLogoProps) {
  return (
    <svg
      viewBox="0 0 36 36"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
    >
      <defs>
        <linearGradient id="sp-bg" x1="0" y1="0" x2="36" y2="36" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#0F172A" />
          <stop offset="100%" stopColor="#1E293B" />
        </linearGradient>
        <linearGradient id="sp-blue" x1="7" y1="6" x2="26" y2="15" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#3B82F6" />
          <stop offset="100%" stopColor="#0EA5E9" />
        </linearGradient>
        <linearGradient id="sp-gold" x1="8" y1="15" x2="28" y2="21" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FACC15" />
          <stop offset="100%" stopColor="#F59E0B" />
        </linearGradient>
        <linearGradient id="sp-red" x1="10" y1="21" x2="29" y2="30" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FB7185" />
          <stop offset="50%" stopColor="#EF4444" />
          <stop offset="100%" stopColor="#DC2626" />
        </linearGradient>
      </defs>

      <rect x="1" y="1" width="34" height="34" rx="9" fill="url(#sp-bg)" />
      <rect x="1.5" y="1.5" width="33" height="33" rx="8.5" stroke="rgba(255,255,255,0.12)" strokeWidth="1" />

      {/* Top split sheet (Blue) */}
      <path
        d="M9.5 11.2C9.5 9.43269 10.9327 8 12.7 8H24.2C25.5255 8 26.6 9.07452 26.6 10.4V11.1C26.6 12.4255 25.5255 13.5 24.2 13.5H12.7C10.9327 13.5 9.5 12.4703 9.5 11.2Z"
        fill="url(#sp-blue)"
      />

      {/* Precision diagonal split slice (Golden Yellow) */}
      <path
        d="M7.5 18.2C7.5 16.7088 8.70883 15.5 10.2 15.5H26.4C27.5598 15.5 28.5 16.4402 28.5 17.6V17.9C28.5 19.3912 27.2912 20.6 25.8 20.6H9.6C8.4402 20.6 7.5 19.6598 7.5 18.5V18.2Z"
        fill="url(#sp-gold)"
      />

      {/* Bottom separated sheet (Crimson Red) */}
      <path
        d="M9.4 24.9C9.4 23.5745 10.4745 22.5 11.8 22.5H23.3C25.0673 22.5 26.5 23.9327 26.5 25.7C26.5 26.9703 25.0673 28 23.3 28H11.8C10.4745 28 9.4 26.9255 9.4 25.6V24.9Z"
        fill="url(#sp-red)"
      />
    </svg>
  );
}
