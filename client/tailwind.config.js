/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{js,jsx}'],
  theme: {
    extend: {
      colors: {
        // Neutral ramp (navy/charcoal)
        night: {
          50: '#f4f6f8',
          100: '#e4e9ee',
          200: '#c9d3dd',
          300: '#a3b3c5',
          400: '#748aa1',
          500: '#526d88',
          600: '#3e5570',
          700: '#32435a',
          800: '#26344a',
          850: '#202b3d',
          900: '#1a2436',
          950: '#0e1522',
        },
        // Primary accent (pitch green)
        pitch: {
          50: '#eafff3',
          100: '#cdfde3',
          200: '#9ef8c9',
          300: '#61eeaa',
          400: '#2bdb8d',
          500: '#0ac174',
          600: '#009c5e',
          700: '#007d4e',
          800: '#046240',
          900: '#055138',
          950: '#002e1f',
        },
        // Secondary (amber / match fire)
        ember: {
          50: '#fff8eb',
          100: '#feefc6',
          200: '#fedd8a',
          300: '#fdc43f',
          400: '#fdb022',
          500: '#f79009',
          600: '#dc6803',
          700: '#b54708',
          800: '#93370d',
          900: '#7a2e0e',
        },
        success: { light: '#6ce9a6', DEFAULT: '#2bdb8d', dark: '#055138' },
        warning: { light: '#fdb022', DEFAULT: '#f79009', dark: '#b54708' },
        error: { light: '#fda29b', DEFAULT: '#f04438', dark: '#b42318' },
        info: { light: '#84caff', DEFAULT: '#2e90fa', dark: '#194185' },
      },
      fontFamily: {
        sans: ['"Inter"', 'ui-sans-serif', 'system-ui', 'sans-serif'],
        display: ['"Barlow Condensed"', '"Inter"', 'sans-serif'],
        mono: ['"JetBrains Mono"', 'ui-monospace', 'monospace'],
      },
      boxShadow: {
        card: '0 1px 2px rgba(6, 12, 24, 0.4), 0 4px 16px rgba(6, 12, 24, 0.25)',
        glow: '0 0 24px rgba(43, 219, 141, 0.25)',
      },
      keyframes: {
        'pulse-dot': {
          '0%, 100%': { opacity: '1', transform: 'scale(1)' },
          '50%': { opacity: '0.5', transform: 'scale(0.75)' },
        },
        'fade-up': {
          from: { opacity: '0', transform: 'translateY(6px)' },
          to: { opacity: '1', transform: 'translateY(0)' },
        },
        'score-pop': {
          '0%': { transform: 'scale(0.85)', opacity: '0.4' },
          '60%': { transform: 'scale(1.04)' },
          '100%': { transform: 'scale(1)', opacity: '1' },
        },
      },
      animation: {
        'pulse-dot': 'pulse-dot 1.6s ease-in-out infinite',
        'fade-up': 'fade-up 0.25s ease-out both',
        'score-pop': 'score-pop 0.35s ease-out',
      },
    },
  },
  plugins: [],
}
