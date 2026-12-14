import {
  Activity, AppWindow, Atom, BarChart3, Bell, Blocks, BookOpen, Boxes, Bug, CalendarDays,
  ChartLine, CheckSquare, CircleDot, CircleUser, ClipboardList, Cloud, CreditCard, Database,
  DatabaseZap, Dna, Drama, FileSignature, FileText, Filter, Fingerprint, Flame, FlaskConical,
  Github, Globe, HardDrive, Hash, Image, Layers, LayoutGrid, LayoutTemplate, LineChart, Mail,
  MapPin, MessageCircle, Microscope, Monitor, Moon, NotebookText, Package, Palette, PenTool,
  Presentation, Rocket, Scale, Search, Server, Sheet, ShieldCheck, Smartphone, Sparkles,
  TestTubes, TrainFront, Triangle, TrendingUp, Video, Workflow, Zap, type LucideIcon,
} from "@/icons";
import { cn } from "@/lib/cn";
import { REMAINING_BRAND_LOGOS } from "./RemainingPluginLogos";

/** Fallback Lucide icons referenced by the plugin catalog when no custom brand SVG is defined. */
const FALLBACK_ICONS: Record<string, LucideIcon> = {
  Activity, AppWindow, Atom, BarChart3, Bell, Blocks, BookOpen, Boxes, Bug, CalendarDays,
  ChartLine, CheckSquare, CircleDot, CircleUser, ClipboardList, Cloud, CreditCard, Database,
  DatabaseZap, Dna, Drama, FileSignature, FileText, Filter, Fingerprint, Flame, FlaskConical,
  Github, Globe, HardDrive, Hash, Image, Layers, LayoutGrid, LayoutTemplate, LineChart, Mail,
  MapPin, MessageCircle, Microscope, Monitor, Moon, NotebookText, Package, Palette, PenTool,
  Presentation, Rocket, Scale, Search, Server, Sheet, ShieldCheck, Smartphone, Sparkles,
  TestTubes, TrainFront, Triangle, TrendingUp, Video, Workflow, Zap,
};

type BrandRenderer = (props: { className?: string }) => React.ReactElement;

/** Authentic multicolor brand marks for Google Workspace, Build with Google, and major plugins. */
const BRAND_LOGOS: Record<string, BrandRenderer> = {
  "google-docs": ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="google-docs">
      <path d="M6 2h8l6 6v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Z" fill="#4285F4" />
      <path d="M14 2v6h6l-6-6Z" fill="#1967D2" />
      <rect x="7.5" y="11.5" width="9" height="1.5" rx="0.75" fill="#FFFFFF" />
      <rect x="7.5" y="14.5" width="9" height="1.5" rx="0.75" fill="#FFFFFF" />
      <rect x="7.5" y="17.5" width="6" height="1.5" rx="0.75" fill="#FFFFFF" />
    </svg>
  ),
  "google-sheets": ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="google-sheets">
      <path d="M6 2h8l6 6v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Z" fill="#34A853" />
      <path d="M14 2v6h6l-6-6Z" fill="#188038" />
      <rect x="7" y="11" width="10" height="7.5" rx="1" fill="none" stroke="#FFFFFF" strokeWidth="1.4" />
      <path d="M7 14.75h10M11.2 11v7.5" stroke="#FFFFFF" strokeWidth="1.3" />
    </svg>
  ),
  "google-slides": ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="google-slides">
      <path d="M6 2h8l6 6v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Z" fill="#FBBC04" />
      <path d="M14 2v6h6l-6-6Z" fill="#F29900" />
      <rect x="7" y="11.5" width="10" height="6.5" rx="1" fill="none" stroke="#FFFFFF" strokeWidth="1.5" />
      <rect x="9.5" y="13.5" width="5" height="2.5" rx="0.4" fill="#FFFFFF" />
    </svg>
  ),
  "google-drive": ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="google-drive">
      <path d="M8.5 3.5h7l5.8 10h-7L8.5 3.5Z" fill="#FFBA00" />
      <path d="M8.5 3.5 2.7 13.5l3.5 6 5.8-10-3.5-6Z" fill="#00AC47" />
      <path d="M6.2 19.5h11.6l3.5-6H9.7l-3.5 6Z" fill="#2684FC" />
      <path d="M8.5 3.5 6.2 7.5 12 13.5l3.5-6-7-4Z" fill="#00832D" opacity="0.22" />
      <path d="M14.3 13.5h7l-3.5 6-3.5-6Z" fill="#EA4335" opacity="0.85" />
      <path d="M6.2 19.5 9.7 13.5H2.7l3.5 6Z" fill="#0066DA" />
    </svg>
  ),
  "google-calendar": ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="google-calendar">
      <rect x="3" y="3" width="18" height="18" rx="3" fill="#FFFFFF" />
      <path d="M6 3h12a3 3 0 0 1 3 3v2H3V6a3 3 0 0 1 3-3Z" fill="#4285F4" />
      <path d="M21 8v10a3 3 0 0 1-3 3h-2V8h5Z" fill="#FBBC04" />
      <path d="M3 16h13v5H6a3 3 0 0 1-3-3v-2Z" fill="#34A853" />
      <path d="M16 16h5v2a3 3 0 0 1-3 3h-2v-5Z" fill="#EA4335" />
      <rect x="6.5" y="7" width="11" height="10" rx="1" fill="#FFFFFF" />
      <text x="12" y="14.7" textAnchor="middle" fontSize="7.2" fontWeight="700" fill="#1967D2" fontFamily="system-ui, sans-serif">31</text>
    </svg>
  ),
  gmail: ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="gmail">
      <path d="M3.5 6.5A2 2 0 0 1 5.5 4.5h1L12 9l5.5-4.5h1a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2h-1.5V10.4L12 14.3 7 10.4v9.1H5.5a2 2 0 0 1-2-2v-11Z" fill="#EA4335" />
      <path d="M3.5 8.2v9.3a2 2 0 0 0 2 2H7V10.4l-3.5-2.2Z" fill="#4285F4" />
      <path d="M20.5 8.2v9.3a2 2 0 0 1-2 2H17V10.4l3.5-2.2Z" fill="#34A853" />
      <path d="M17 10.4V4.5h1.5a2 2 0 0 1 2 2v1.7L17 10.4Z" fill="#FBBC04" />
      <path d="M7 10.4V4.5H5.5a2 2 0 0 0-2 2v1.7L7 10.4Z" fill="#C5221F" />
    </svg>
  ),
  "gemini-api": ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="gemini-api">
      <defs>
        <linearGradient id="tx-gemini-grad-h" x1="2" y1="12" x2="22" y2="12" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FBBC04" />
          <stop offset="48%" stopColor="#34A853" />
          <stop offset="100%" stopColor="#4285F4" />
        </linearGradient>
        <radialGradient id="tx-gemini-grad-top" cx="12" cy="4" r="11" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#EA4335" />
          <stop offset="55%" stopColor="#EA4335" stopOpacity="0.45" />
          <stop offset="100%" stopColor="#EA4335" stopOpacity="0" />
        </radialGradient>
        <radialGradient id="tx-gemini-grad-left" cx="4" cy="12" r="9" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FBBC04" />
          <stop offset="70%" stopColor="#FBBC04" stopOpacity="0" />
        </radialGradient>
        <radialGradient id="tx-gemini-grad-bottom" cx="12" cy="21" r="9" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#34A853" />
          <stop offset="75%" stopColor="#34A853" stopOpacity="0" />
        </radialGradient>
        <clipPath id="tx-gemini-star-clip">
          <path d="M12 2c.75 5.45 4.55 9.25 10 10-5.45.75-9.25 4.55-10 10-.75-5.45-4.55-9.25-10-10 5.45-.75 9.25-4.55 10-10Z" />
        </clipPath>
      </defs>
      <g clipPath="url(#tx-gemini-star-clip)">
        <rect x="2" y="2" width="20" height="20" fill="url(#tx-gemini-grad-h)" />
        <rect x="2" y="2" width="20" height="20" fill="url(#tx-gemini-grad-bottom)" />
        <rect x="2" y="2" width="20" height="20" fill="url(#tx-gemini-grad-left)" />
        <rect x="2" y="2" width="20" height="20" fill="url(#tx-gemini-grad-top)" />
      </g>
    </svg>
  ),
  "chrome-devtools": ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="chrome-devtools">
      <circle cx="12" cy="12" r="9.5" fill="#34A853" />
      <path d="M12 2.5A9.5 9.5 0 0 1 20.3 7.4H12A4.6 4.6 0 0 0 7.7 10.3L3.8 7.1A9.5 9.5 0 0 1 12 2.5Z" fill="#EA4335" />
      <path d="M20.3 7.4A9.5 9.5 0 0 1 12 21.5l3.9-6.8A4.6 4.6 0 0 0 12 7.4h8.3Z" fill="#FBBC04" />
      <circle cx="12" cy="12" r="4.4" fill="#FFFFFF" />
      <circle cx="12" cy="12" r="3.3" fill="#4285F4" />
    </svg>
  ),
  "android-cli": ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="android-cli">
      <path d="M2.6 9.5 6.4 13l-3.8 3.5" fill="none" stroke="#4285F4" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M8.5 16.5a6.5 6.5 0 0 1 13 0h-13Z" fill="#3DDC84" />
      <path d="M11.6 10.6 10.3 8.3M18.4 10.6l1.3-2.3" stroke="#3DDC84" strokeWidth="1.4" strokeLinecap="round" />
      <circle cx="12.7" cy="13.8" r="0.85" fill="#0B1B13" />
      <circle cx="17.3" cy="13.8" r="0.85" fill="#0B1B13" />
    </svg>
  ),
  firebase: ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="firebase">
      <path d="M5.5 18.2 8.2 4.3c.15-.75 1.15-.9 1.52-.23l2.43 4.46 3.05-3.1c.5-.52 1.38-.23 1.5.49L18.5 18.2 12 21.8l-6.5-3.6Z" fill="#FFA000" />
      <path d="M5.5 18.2 12.15 8.53 18.5 18.2 12 21.8l-6.5-3.6Z" fill="#FFCA28" />
      <path d="M5.5 18.2 12.15 8.53l-2.43-4.46c-.37-.67-1.37-.52-1.52.23L5.5 18.2Z" fill="#F57F17" />
    </svg>
  ),
  "dart-flutter": ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="dart-flutter">
      <path d="M13.5 2.5 4.2 11.8l2.9 2.9 12.2-12.2h-5.8Z" fill="#54C5F8" />
      <path d="M13.5 11.3 8.5 16.3l2.9 2.9 7.9-7.9h-5.8Z" fill="#29B6F6" />
      <path d="M11.4 19.2 13.5 21.3h5.8l-5-5-2.9 2.9Z" fill="#01579B" />
    </svg>
  ),
  "google-cloud-developer": ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="google-cloud-developer">
      <path d="M15.4 8.6a5.4 5.4 0 0 0-9.6 1.5A4.2 4.2 0 0 0 6.5 18.5h10.8a3.8 3.8 0 0 0 .4-7.55 5.4 5.4 0 0 0-2.3-2.35Z" fill="#4285F4" />
      <path d="M15.4 8.6a5.4 5.4 0 0 0-9.6 1.5l2.8 1.6a2.4 2.4 0 0 1 4.4-.5l2.4-2.6Z" fill="#EA4335" />
      <path d="M6.5 18.5h5.5v-3H6.5a1.5 1.5 0 0 1 0-3v-2.4a4.2 4.2 0 0 0 0 8.4Z" fill="#34A853" />
      <path d="M12 18.5h5.3a3.8 3.8 0 0 0 2.7-6.4l-2.2 2.1a1.1 1.1 0 0 1-.5 1.3H12v3Z" fill="#FBBC04" />
    </svg>
  ),
  "google-developer-knowledge": ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="google-developer-knowledge">
      <path d="M3.2 12 9.4 6.2c.6-.55 1.55-.5 2.1.1s.5 1.55-.1 2.1L7.5 12l-4.3 0Z" fill="#4285F4" />
      <path d="M3.2 12 9.4 17.8c.6.55 1.55.5 2.1-.1s.5-1.55-.1-2.1L7.5 12H3.2Z" fill="#EA4335" />
      <path d="M20.8 12 14.6 6.2c-.6-.55-1.55-.5-2.1.1s-.5 1.55.1 2.1L16.5 12h4.3Z" fill="#FBBC04" />
      <path d="M20.8 12 14.6 17.8c-.6.55-1.55.5-2.1-.1s-.5-1.55.1-2.1L16.5 12h4.3Z" fill="#34A853" />
    </svg>
  ),
  robotics: ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="robotics">
      <rect x="4.5" y="4" width="15" height="10" rx="5" fill="none" stroke="#4285F4" strokeWidth="2.1" />
      <circle cx="9.5" cy="9" r="1.4" fill="#4285F4" />
      <circle cx="14.5" cy="9" r="1.4" fill="#4285F4" />
      <rect x="6" y="16.5" width="12" height="3.5" rx="1.2" fill="none" stroke="#4285F4" strokeWidth="2" />
    </svg>
  ),
  "google-antigravity-sdk": ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="google-antigravity-sdk">
      <defs>
        <linearGradient id="tx-agy-arch-grad" x1="4" y1="20" x2="20" y2="4" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#4285F4" />
          <stop offset="40%" stopColor="#EA4335" />
          <stop offset="70%" stopColor="#FBBC04" />
          <stop offset="100%" stopColor="#34A853" />
        </linearGradient>
      </defs>
      <path
        d="M4.2 19.6c3.2-4.8 5.2-12.5 7.8-15.2 2.6 2.7 4.6 10.4 7.8 15.2-2.7-1.2-5.1-3.4-7.8-3.4s-5.1 2.2-7.8 3.4Z"
        fill="url(#tx-agy-arch-grad)"
      />
      <path
        d="M8.8 15.2c1.1-2.4 2.1-5.6 3.2-7.4 1.1 1.8 2.1 5 3.2 7.4-1.1-.6-2.1-.9-3.2-.9s-2.1.3-3.2.9Z"
        fill="#0B0F17"
        opacity="0.32"
      />
    </svg>
  ),
  "modern-web-guidance": ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="modern-web-guidance">
      <path
        d="M9.5 4.5C7.8 4.5 7 5.5 7 7v2.4c0 1.2-.8 2.1-2 2.6 1.2.5 2 1.4 2 2.6V17c0 1.5.8 2.5 2.5 2.5"
        fill="none"
        stroke="#4285F4"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M14.5 4.5C16.2 4.5 17 5.5 17 7v2.4c0 1.2.8 2.1 2 2.6-1.2.5-2 1.4-2 2.6V17c0 1.5-.8 2.5-2.5 2.5"
        fill="none"
        stroke="#4285F4"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path d="M12 8.2c.4 2.1 1.7 3.4 3.8 3.8-2.1.4-3.4 1.7-3.8 3.8-.4-2.1-1.7-3.4-3.8-3.8 2.1-.4 3.4-1.7 3.8-3.8Z" fill="#FBBC04" />
    </svg>
  ),
  "data-agent-kit": ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="data-agent-kit">
      <path d="M7.5 17.8h9.2a3.6 3.6 0 0 0 .5-7.15A5 5 0 0 0 7.9 9.5a3.8 3.8 0 0 0-.4 8.3Z" fill="none" stroke="#4285F4" strokeWidth="1.9" strokeLinejoin="round" />
      <path d="M16.7 10.65A5 5 0 0 0 7.9 9.5" fill="none" stroke="#EA4335" strokeWidth="1.9" strokeLinecap="round" />
      <path d="M4.2 13.5h5.2M5.5 16h3.2" stroke="#FBBC04" strokeWidth="1.8" strokeLinecap="round" />
      <path d="M15.8 11.4c.25 1.1.9 1.75 2 2-1.1.25-1.75.9-2 2-.25-1.1-.9-1.75-2-2 1.1-.25 1.75-.9 2-2Z" fill="#34A853" />
    </svg>
  ),
  "google-health-developer": ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="google-health-developer">
      <path d="M3.2 12 9.4 6.2c.6-.55 1.55-.5 2.1.1s.5 1.55-.1 2.1L7.5 12l-4.3 0Z" fill="#4285F4" />
      <path d="M3.2 12 9.4 17.8c.6.55 1.55.5 2.1-.1s.5-1.55-.1-2.1L7.5 12H3.2Z" fill="#EA4335" />
      <path d="M20.8 12 14.6 6.2c-.6-.55-1.55-.5-2.1.1s-.5 1.55.1 2.1L16.5 12h4.3Z" fill="#FBBC04" />
      <path d="M20.8 12 14.6 17.8c-.6.55-1.55.5-2.1-.1s-.5-1.55.1-2.1L16.5 12h4.3Z" fill="#34A853" />
    </svg>
  ),
  "google-home-developer": ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="google-home-developer">
      <path d="M12 3.4 4.2 10.4v2.6L12 6l7.8 7v-2.6L12 3.4Z" fill="#EA4335" />
      <path d="M4.2 10.4V19a1.4 1.4 0 0 0 1.4 1.4h2.6v-7.8l-4-2.2Z" fill="#FBBC04" />
      <path d="M19.8 10.4V19a1.4 1.4 0 0 1-1.4 1.4h-2.6v-7.8l4-2.2Z" fill="#4285F4" />
      <path d="M5.6 20.4h12.8v-3H5.6v3Z" fill="#34A853" />
    </svg>
  ),
  "elephant-goldfish-model": ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="elephant-goldfish-model">
      <path d="M4 13.5c0-3 2-5.2 4.8-5.2 2.2 0 3.7 1.3 3.7 3.4v4.6h-2v-2.2H8.4v2.2h-2v-2.4c-1.4-.2-2.4-.9-2.4-2.4Z" fill="#4285F4" />
      <path d="M11.6 10.8c1.1 0 1.9.7 1.9 1.9 0 1-.5 1.8-1.4 2.1" fill="none" stroke="#4285F4" strokeWidth="1.6" strokeLinecap="round" />
      <path d="M14.2 12.2c1.2-2.2 3.6-2.8 5.2-1.2l2.1-1.6-.6 3.1.6 3.1-2.1-1.6c-1.6 1.6-4 1-5.2-1.8Z" fill="#FA7B17" />
    </svg>
  ),
  "google-maps-platform": ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="google-maps-platform">
      <path d="M12 2.5a7 7 0 0 0-7 7c0 5.1 7 12 7 12s7-6.9 7-12a7 7 0 0 0-7-7Z" fill="#34A853" />
      <path d="M12 2.5a7 7 0 0 0-5.8 3.1l4.2 3.5L15 3.2A7 7 0 0 0 12 2.5Z" fill="#EA4335" />
      <path d="M6.2 5.6A7 7 0 0 0 5 9.5c0 1.4.5 2.9 1.3 4.3l4.1-4.7-4.2-3.5Z" fill="#FBBC04" />
      <path d="M15 3.2 10.4 9.1l4.2 3.5L18.7 8A7 7 0 0 0 15 3.2Z" fill="#4285F4" />
      <circle cx="12" cy="9.5" r="2.6" fill="#FFFFFF" />
    </svg>
  ),
  figma: ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="figma">
      <path d="M8.5 3h3.5v6H8.5a3 3 0 1 1 0-6Z" fill="#F24E1E" />
      <path d="M12 3h3.5a3 3 0 1 1 0 6H12V3Z" fill="#FF7262" />
      <path d="M8.5 9H12v6H8.5a3 3 0 1 1 0-6Z" fill="#A259FF" />
      <circle cx="15" cy="12" r="3" fill="#1ABCFE" />
      <path d="M8.5 15H12v3a3 3 0 1 1-3.5-3Z" fill="#0ACF83" />
    </svg>
  ),
  canva: ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="canva">
      <defs>
        <linearGradient id="tx-canva-grad" x1="2.5" y1="2.5" x2="21.5" y2="21.5" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#00C4CC" />
          <stop offset="52%" stopColor="#3B82F6" />
          <stop offset="100%" stopColor="#7D2AE8" />
        </linearGradient>
      </defs>
      <circle cx="12" cy="12" r="9.6" fill="url(#tx-canva-grad)" />
      <text
        x="12"
        y="14.1"
        textAnchor="middle"
        fontSize="6.1"
        fontWeight="700"
        fontStyle="italic"
        fill="#FFFFFF"
        fontFamily="Georgia, 'Times New Roman', serif"
        letterSpacing="-0.2"
      >
        Canva
      </text>
    </svg>
  ),
  invideo: ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="invideo">
      <rect x="2.5" y="2.5" width="19" height="19" rx="5" fill="#FDE047" />
      <path
        d="M8 10.6c0-2.5 1.9-4.3 4.3-4.3 2.5 0 4.4 1.8 4.4 4.3v3.1c0 1.7-1.1 2.9-2.7 2.9-.8 0-1.4-.3-1.8-.8-.5.5-1.1.8-1.9.8-1.3 0-2.3-.9-2.3-2.2v-1.3c-1.1 0-1.8-.6-1.8-1.4 0-.7.7-1.1 1.8-1.1Z"
        fill="#0A0A0A"
      />
      <circle cx="10.9" cy="10.4" r="1.15" fill="#FFFFFF" />
      <circle cx="14.1" cy="10.4" r="1.15" fill="#FFFFFF" />
    </svg>
  ),
  "kling-ai": ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="kling-ai">
      <rect x="2" y="2" width="20" height="20" rx="5" fill="#0B0B0D" />
      <g fill="none" stroke="#FFFFFF" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
        <ellipse cx="11.5" cy="11.2" rx="6.4" ry="3.8" transform="rotate(-28 11.5 11.2)" />
        <ellipse cx="12.5" cy="12.8" rx="6.4" ry="3.8" transform="rotate(28 12.5 12.8)" />
      </g>
    </svg>
  ),
  mobbin: ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="mobbin">
      <rect x="2.5" y="2.5" width="19" height="19" rx="5" fill="#0A0A0A" />
      <path
        d="M5.5 15.8v-3.5l2.7-4.1h2.4l-1 4.1 2.9-4.1h2.7l-1.1 4.5 1.8-2.3h2.6v5.4h-3.1v-2l-1.6 2h-3.3l.6-2.5-1.9 2.5H5.5Z"
        fill="#FFFFFF"
      />
    </svg>
  ),
  "science-overview": ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="science-overview">
      <g fill="none" stroke="currentColor" strokeWidth="1.75">
        <ellipse cx="12" cy="12" rx="9" ry="4.2" transform="rotate(45 12 12)" />
        <ellipse cx="12" cy="12" rx="9" ry="4.2" transform="rotate(-45 12 12)" />
      </g>
      <circle cx="12" cy="12" r="1.7" fill="currentColor" />
    </svg>
  ),
  "scientific-literature": ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="scientific-literature">
      <rect x="2.5" y="2.5" width="19" height="19" rx="4" fill="#29210B" stroke="#EAB308" strokeWidth="1.5" />
      <circle cx="17.8" cy="6.4" r="1.15" fill="none" stroke="#FDE047" strokeWidth="0.9" />
      <text x="11.2" y="15.3" textAnchor="middle" fontSize="9.2" fontWeight="700" fill="#FEF08A" fontFamily="system-ui, sans-serif">
        Sl
      </text>
      <line x1="6.5" y1="18.3" x2="11.5" y2="18.3" stroke="#EAB308" strokeWidth="1.1" strokeLinecap="round" />
    </svg>
  ),
  "structural-biology": ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="structural-biology">
      <rect x="2.5" y="2.5" width="19" height="19" rx="4" fill="#231233" stroke="#A855F7" strokeWidth="1.5" />
      <circle cx="17.8" cy="6.4" r="1.15" fill="none" stroke="#D8B4FE" strokeWidth="0.9" />
      <text x="11.2" y="15.3" textAnchor="middle" fontSize="9.2" fontWeight="700" fill="#E9D5FF" fontFamily="system-ui, sans-serif">
        Sb
      </text>
      <line x1="6.5" y1="18.3" x2="11.5" y2="18.3" stroke="#A855F7" strokeWidth="1.1" strokeLinecap="round" />
    </svg>
  ),
  genomics: ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="genomics">
      <rect x="2.5" y="2.5" width="19" height="19" rx="4" fill="#0F291A" stroke="#4ADE80" strokeWidth="1.5" />
      <circle cx="17.8" cy="6.4" r="1.15" fill="none" stroke="#86EFAC" strokeWidth="0.9" />
      <text x="11.2" y="15.3" textAnchor="middle" fontSize="9.2" fontWeight="700" fill="#BBF7D0" fontFamily="system-ui, sans-serif">
        Gn
      </text>
      <line x1="6.5" y1="18.3" x2="11.5" y2="18.3" stroke="#4ADE80" strokeWidth="1.1" strokeLinecap="round" />
    </svg>
  ),
  chemistry: ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="chemistry">
      <rect x="2.5" y="2.5" width="19" height="19" rx="4" fill="#12233B" stroke="#60A5FA" strokeWidth="1.5" />
      <circle cx="17.8" cy="6.4" r="1.15" fill="none" stroke="#93C5FD" strokeWidth="0.9" />
      <text x="11.2" y="15.3" textAnchor="middle" fontSize="9.2" fontWeight="700" fill="#BFDBFE" fontFamily="system-ui, sans-serif">
        Ch
      </text>
      <line x1="6.5" y1="18.3" x2="11.5" y2="18.3" stroke="#60A5FA" strokeWidth="1.1" strokeLinecap="round" />
    </svg>
  ),
  "mass-spectrometry": ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="mass-spectrometry">
      <rect x="2.5" y="2.5" width="19" height="19" rx="4" fill="#331515" stroke="#F87171" strokeWidth="1.5" />
      <circle cx="17.8" cy="6.4" r="1.15" fill="none" stroke="#FCA5A5" strokeWidth="0.9" />
      <text x="11.2" y="15.3" textAnchor="middle" fontSize="9.2" fontWeight="700" fill="#FECACA" fontFamily="system-ui, sans-serif">
        Ms
      </text>
      <line x1="6.5" y1="18.3" x2="11.5" y2="18.3" stroke="#F87171" strokeWidth="1.1" strokeLinecap="round" />
    </svg>
  ),
  slack: ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="slack">
      <rect x="10.2" y="3" width="2.8" height="6.8" rx="1.4" fill="#36C5F0" />
      <circle cx="7.6" cy="8.4" r="1.4" fill="#36C5F0" />
      <rect x="14.2" y="10.2" width="6.8" height="2.8" rx="1.4" fill="#2EB67D" />
      <circle cx="15.6" cy="7.6" r="1.4" fill="#2EB67D" />
      <rect x="11" y="14.2" width="2.8" height="6.8" rx="1.4" fill="#ECB22E" />
      <circle cx="16.4" cy="15.6" r="1.4" fill="#ECB22E" />
      <rect x="3" y="11" width="6.8" height="2.8" rx="1.4" fill="#E01E5A" />
      <circle cx="8.4" cy="16.4" r="1.4" fill="#E01E5A" />
    </svg>
  ),
  stripe: ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="stripe">
      <rect x="3" y="3" width="18" height="18" rx="4.5" fill="#635BFF" />
      <path d="M14.8 9.2c0-.9-.8-1.4-2.1-1.4-1.3 0-2.6.4-3.4.9v2.3c.9-.5 2.1-.9 3.2-.9.7 0 1 .2 1 .6 0 .4-.4.6-1.4.9-2.2.6-3.3 1.4-3.3 3.1 0 1.8 1.4 3 3.6 3 1.4 0 2.7-.4 3.6-1v-2.4c-.9.6-2.1 1-3.3 1-.8 0-1.2-.2-1.2-.7 0-.4.4-.6 1.5-.9 2.2-.6 3.3-1.4 3.3-3.1 0-.5-.1-1-.5-1.4Z" fill="#FFFFFF" />
    </svg>
  ),
  vercel: ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="vercel">
      <path d="M12 4.2 21 19.8H3L12 4.2Z" fill="currentColor" />
    </svg>
  ),
  supabase: ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="supabase">
      <path d="M13.4 20.6c-.5.6-1.5.25-1.5-.52V13.5h6.8c.9 0 1.4 1.04.83 1.74l-6.13 5.36Z" fill="#3ECF8E" />
      <path d="M10.6 3.4c.5-.6 1.5-.25 1.5.52v6.58H5.3c-.9 0-1.4-1.04-.83-1.74l6.13-5.36Z" fill="#24B47E" />
    </svg>
  ),
  linear: ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="linear">
      <circle cx="12" cy="12" r="9.2" fill="#5E6AD2" />
      <path d="M5.5 14.5 9.5 18.5M4.5 11.2 12.8 19.5M7 8.4 15.6 17" stroke="#FFFFFF" strokeWidth="1.7" strokeLinecap="round" />
    </svg>
  ),
  notion: ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="notion">
      <path d="M5.2 5.4l10.6-.8 3.2 2.4v12l-11 .8-2.8-2.4V5.4z" fill="#FFFFFF" stroke="#18181B" strokeWidth="1.2" strokeLinejoin="round" />
      <path d="M9.4 16.4V9.3l5.2 6.8V9.2" fill="none" stroke="#18181B" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ),
  cloudflare: ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="cloudflare">
      <path d="M16.5 17.5H6.8a3.8 3.8 0 0 1-.4-7.55 5.2 5.2 0 0 1 9.9-1.15 4.2 4.2 0 0 1 .2 8.7Z" fill="#F38020" />
      <path d="M17.2 11.2a3.3 3.3 0 0 1 .4 6.3h-4.6l4.2-6.3Z" fill="#FAAE40" />
    </svg>
  ),
  dropbox: ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="dropbox">
      <rect x="2.2" y="2.2" width="19.6" height="19.6" rx="4.8" fill="#0061FF" />
      <path d="M8.8 6.8L5.2 9.2l3.6 2.3L12 9.2 8.8 6.8zm6.4 0L12 9.2l3.2 2.3 3.6-2.3-3.6-2.4zM5.2 13.8l3.6 2.4 3.2-2.4-3.2-2.3-3.6 2.3zm10-2.3L12 13.8l3.2 2.4 3.6-2.4-3.6-2.3zm-6.4 5.8L12 19.6l3.2-2.3L12 15l-3.2 2.3z" fill="#FFFFFF" />
    </svg>
  ),
  "atlassian-teamwork": ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="atlassian-teamwork">
      <rect x="2.2" y="2.2" width="19.6" height="19.6" rx="5.2" fill="#18181B" />
      <path d="M8.5 8.5l7 7M15.5 8.5l-7 7" stroke="#64748B" strokeWidth="1.5" strokeLinecap="round" />
      <circle cx="8.5" cy="8.5" r="2.5" fill="none" stroke="#38BDF8" strokeWidth="2.1" />
      <circle cx="15.5" cy="8.5" r="2.5" fill="none" stroke="#4ADE80" strokeWidth="2.1" />
      <circle cx="8.5" cy="15.5" r="2.5" fill="none" stroke="#FB923C" strokeWidth="2.1" />
      <circle cx="15.5" cy="15.5" r="2.5" fill="none" stroke="#C084FC" strokeWidth="2.1" />
    </svg>
  ),
  clickup: ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="clickup">
      <path d="M4.6 11.4L12 4.4l7.4 7-2.6 2.6L12 9.4 7.2 14l-2.6-2.6Z" fill="#FF3B8D" />
      <path d="M4.6 15.2a8.2 8.2 0 0 0 14.8 0l-2.8-1.9a5 5 0 0 1-9.2 0l-2.8 1.9Z" fill="#49CCF9" />
    </svg>
  ),
  looker: ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="looker">
      <circle cx="13.5" cy="14" r="5" fill="none" stroke="#4285F4" strokeWidth="2.4" />
      <circle cx="9.2" cy="8.2" r="2.6" fill="none" stroke="#EA4335" strokeWidth="2" />
      <circle cx="14.2" cy="5.5" r="1.5" fill="#FBBC04" />
      <circle cx="7" cy="13.5" r="1.6" fill="#34A853" />
    </svg>
  ),
  databricks: ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="databricks">
      <rect x="2.2" y="2.2" width="19.6" height="19.6" rx="5.2" fill="#FFFFFF" />
      <path d="M12 5.4L5.6 8.9 12 12.4l6.4-3.5L12 5.4Z" fill="none" stroke="#FF3621" strokeWidth="1.6" strokeLinejoin="round" />
      <path d="M5.6 12.1L12 15.6l6.4-3.5M5.6 15.2L12 18.7l6.4-3.5" fill="none" stroke="#FF3621" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ),
  hubspot: ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="hubspot">
      <circle cx="14.5" cy="12" r="3.4" fill="none" stroke="#FF7A59" strokeWidth="2.2" />
      <circle cx="14.5" cy="5.5" r="1.6" fill="#FF7A59" />
      <circle cx="14.5" cy="18.5" r="1.6" fill="#FF7A59" />
      <circle cx="7.2" cy="12" r="2.1" fill="#FF7A59" />
      <path d="M14.5 7.1v1.5M14.5 15.4v1.5M9.3 12h1.8" stroke="#FF7A59" strokeWidth="2" strokeLinecap="round" />
    </svg>
  ),
  context7: ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="context7">
      <rect x="2.2" y="2.2" width="19.6" height="19.6" rx="5.2" fill="#10B981" />
      <path d="M9.6 7.4H7.4v9.2h2.2M14.4 7.4h2.2v9.2h-2.2" fill="none" stroke="#FFFFFF" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M10.4 9.6h3.4l-1.9 5" fill="none" stroke="#FFFFFF" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ),
  ...REMAINING_BRAND_LOGOS,
};

/** Bare plugin logo glyph (used inside prompt cards, detail headers, etc.). */
export function PluginGlyph({
  name,
  icon,
  tint,
  className,
}: {
  name?: string;
  icon: string;
  tint: string;
  className?: string;
}) {
  const Brand = name ? BRAND_LOGOS[name] : undefined;
  if (Brand) {
    return <Brand className={cn("size-7 shrink-0", tint, className)} />;
  }
  const Icon = FALLBACK_ICONS[icon] ?? Server;
  return <Icon aria-hidden className={cn("size-6 shrink-0", tint, className)} />;
}

/** Framed square plugin logo tile (used on marketplace cards, featured cluster, and installed rows). */
export function PluginLogo({
  name,
  icon,
  tint,
  className,
  boxClassName,
}: {
  name?: string;
  icon: string;
  tint: string;
  className?: string;
  boxClassName?: string;
}) {
  return (
    <span className={cn("flex size-11 shrink-0 items-center justify-center rounded-xl bg-veil-raised", boxClassName)}>
      <PluginGlyph name={name} icon={icon} tint={tint} className={className} />
    </span>
  );
}
