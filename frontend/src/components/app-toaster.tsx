import { Toaster } from "sonner";
import { useTheme } from "@/components/theme-provider";
import { useLanguage } from "@/i18n";

/**
 * The single host for the `toast()` messages pages already send (library adds, account, Sonarr/Radarr, failed saves).
 * Styled with the app's own tokens and theme, mirrored for Arabic, and kept clear of the iPhone notch and home bar.
 */
export default function AppToaster() {
  const { theme } = useTheme();
  const { language } = useLanguage();
  return <Toaster
    theme={theme}
    dir={language === "ar" ? "rtl" : "ltr"}
    position="top-center"
    offset={{ top: "max(1rem, env(safe-area-inset-top))" }}
    mobileOffset={{ top: "max(0.75rem, env(safe-area-inset-top))", left: "max(0.75rem, env(safe-area-inset-left))", right: "max(0.75rem, env(safe-area-inset-right))" }}
    style={{ "--normal-bg": "var(--popover)", "--normal-text": "var(--popover-foreground)", "--normal-border": "var(--border)", "--border-radius": "var(--radius)" } as React.CSSProperties}
  />;
}
