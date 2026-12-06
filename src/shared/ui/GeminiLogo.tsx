import { useId } from 'react';

type GeminiLogoProps = {
  className?: string;
};

/** Rendered by the shared LLMProviderLogo when the provider is Gemini. */
const GeminiLogo = ({ className = 'w-5 h-5' }: GeminiLogoProps) => {
  // one gradient id per instance: several logos on a page must not share (and lose) one definition
  const gradientId = `gemini-logo-${useId().replace(/:/g, '')}`;
  return (
    <svg viewBox="0 0 24 24" role="img" aria-label="Gemini" className={className} xmlns="http://www.w3.org/2000/svg">
      <defs>
        <linearGradient id={gradientId} x1="4" y1="20" x2="20" y2="4" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#1C7DFF" />
          <stop offset="0.52" stopColor="#1C69FF" />
          <stop offset="1" stopColor="#F0DCD6" />
        </linearGradient>
      </defs>
      <path
        d="M12 2c.36 5.32 4.68 9.64 10 10-5.32.36-9.64 4.68-10 10-.36-5.32-4.68-9.64-10-10 5.32-.36 9.64-4.68 10-10Z"
        fill={`url(#${gradientId})`}
      />
    </svg>
  );
};

export default GeminiLogo;
