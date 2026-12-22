/** @type {import('tailwindcss').Config} */
export default {
  content: ['./src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        background: 'var(--background)',
        surface: { DEFAULT: 'var(--surface)', sunken: 'var(--surface-sunken)' },
        foreground: 'var(--foreground)',
        primary: { DEFAULT: 'var(--primary)', foreground: 'var(--primary-foreground)' },
        accent: { DEFAULT: 'var(--accent)', foreground: 'var(--accent-foreground)' },
        border: 'var(--border)',
        'muted-foreground': 'var(--muted-foreground)',
        destructive: { DEFAULT: 'var(--destructive)', foreground: 'var(--destructive-foreground)' },
        ring: 'var(--ring)',
        caution: 'var(--caution)',
        inverse: 'var(--inverse)',
        'on-inverse': 'var(--on-inverse)',
        'on-inverse-soft': 'var(--on-inverse-soft)',
        'cobalt-light': 'var(--cobalt-light)',
      },
      fontFamily: { sans: ['var(--font-sans)'], serif: ['var(--font-serif)'], mono: ['var(--font-mono)'] },
      borderRadius: { control: 'var(--radius-control)', container: 'var(--radius-container)' },
    },
  },
  plugins: [],
};
