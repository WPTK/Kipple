import { cva, type VariantProps } from "class-variance-authority";
import { useLayoutEffect, useRef, useState, type ButtonHTMLAttributes } from "react";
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
 * A native `disabled` button drops keyboard focus to the page the moment it turns off, so Tab starts from the top. A
 * button that is turned off while it holds the focus is therefore marked `aria-disabled` instead: it keeps its place, is
 * announced as unavailable, and activating it does nothing. It turns `disabled` once focus has moved on.
 * Pass `aria-disabled` where focus may arrive while the button is already off.
 * As it keeps the focus, an Enter still held down when it turns on again would press it once more, and again after each
 * request: a held key acts on it only while it has not been off since the key went down.
 */
export function Button({ className, variant, size, type = "button", onClick, onKeyDown, onFocus, onBlur, disabled, ...props }: ButtonProps) {
  const [focused, setFocused] = useState(false);
  const off = props["aria-disabled"] === true || props["aria-disabled"] === "true" || (disabled && focused);
  const offSincePress = useRef(false);
  useLayoutEffect(() => {
    if (off) offSincePress.current = true;
  }, [off]);
  return (
    <button
      type={type}
      className={cn(buttonVariants({ variant, size }), className)}
      {...props}
      disabled={disabled && !focused}
      aria-disabled={off || undefined}
      onClick={off ? (e) => e.preventDefault() : onClick}
      onKeyDown={(e) => {
        if (!e.repeat) offSincePress.current = !!off;
        else if (e.key === "Enter" && offSincePress.current) e.preventDefault();
        onKeyDown?.(e);
      }}
      onFocus={(e) => {
        setFocused(true);
        onFocus?.(e);
      }}
      onBlur={(e) => {
        // A window that goes to the background blurs the button too, but it is still the page's focused element.
        if (document.activeElement !== e.currentTarget) setFocused(false);
        onBlur?.(e);
      }}
    />
  );
}
