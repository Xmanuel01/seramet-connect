import { cn } from "@/lib/utils";

export type ButtonVariant = "default" | "primary" | "ghost" | "danger";
export function buttonClass(variant: ButtonVariant = "default", className?: string) {
  const v = {
    default: "border border-border bg-card hover:bg-secondary",
    primary: "bg-primary text-primary-foreground hover:opacity-90",
    ghost: "text-muted-foreground hover:bg-secondary hover:text-foreground",
    danger: "bg-danger-soft text-danger hover:opacity-90",
  }[variant];
  return cn(
    "seramet-button inline-flex h-9 items-center justify-center gap-1.5 rounded-md px-3 text-[13px] font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-50",
    v,
    className,
  );
}
