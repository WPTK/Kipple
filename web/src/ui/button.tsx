import { cva, type VariantProps } from "class-variance-authority";
import { useState, type ButtonHTMLAttributes } from "react";
import { cn } from "@/lib/cn";

// shadcn-style button, hand-written on the scheme tokens. Every size keeps a
// 44 x 44 px minimum hit area (Apple HIG; WCAG 2.5.8 asks for 24).
export const buttonVariants = cva(
  "inline-flex max-w-full shrink-0 items-center justify-center gap-2 rounded-lg text-sm font-medium transition-colors select-none disabled:pointer-events-none disabled:opacity-50 aria-disabled:pointer-events-none aria-disabled:opacity-50 [&_svg]:size-5 [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        solid: "bg-accent text-bg hover:opacity-90",
        outline: "border border-line bg-surface text-fg hover:bg-selection",
        ghost: "text-fg hover:bg-selection",
        link: "text-link underline underline-offset-2",
        // A destructive action: the one look for Delete, Forget, Reset and Sign out, and for the confirm button of their dialogs.
        // Its hover underlines the label: danger text on the selection fill is under 4.5:1 in six schemes, so it never sits
        // on it. Not a box-shadow: the focus ring's gap is an unlayered box-shadow and would cancel it while focused.
        danger: "border border-danger bg-surface font-semibold text-danger underline-offset-2 hover:underline",
      },
      size: {
        default: "min-h-11 min-w-11 px-4",
        icon: "size-11",
      },
    },
    defaultVariants: { variant: "outline", size: "default" },
  },
);

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement>, VariantProps<typeof buttonVariants> {}

/**
 * A button that turns off while it has the keyboard's focus keeps it: a native `disabled` button drops focus to the
 * page the moment it turns off, so Enter again does nothing. It is `aria-disabled` instead until focus leaves it: still
 * focusable, announced as unavailable, and activating it does nothing (here, for every caller, and for a caller that
 * sets `aria-disabled` itself).
 */
export function Button({ className, variant, size, type = "button", onClick, onFocus, onBlur, disabled, "aria-disabled": ariaDisabled, ...props }: ButtonProps) {
  const [focused, setFocused] = useState(false);
  const off = disabled || ariaDisabled === true || ariaDisabled === "true";
  return (
    <button
      type={type}
      className={cn(buttonVariants({ variant, size }), className)}
      disabled={disabled && !focused}
      aria-disabled={(disabled && focused) || ariaDisabled}
      onClick={off ? (e) => e.preventDefault() : onClick}
      onFocus={(e) => {
        setFocused(true);
        onFocus?.(e);
      }}
      onBlur={(e) => {
        setFocused(false);
        onBlur?.(e);
      }}
      {...props}
    />
  );
}
