"use client";

import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/shared/lib/utils";
import { Button, type ButtonProps } from "@/shared/components/ui/button";
import { Input } from "@/shared/components/ui/input";
import { Textarea } from "@/shared/components/ui/textarea";

const InputGroup = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ className, ...props }, ref) => (
    <div
      ref={ref}
      data-slot="input-group"
      role="group"
      className={cn(
        "group/input-group relative flex w-full min-w-0 flex-col rounded-[24px] border border-border/80 bg-automl-surface shadow-[0_2px_12px_-4px_rgba(15,23,42,0.06)] transition-[border-color,box-shadow,background-color] duration-200 dark:shadow-[0_4px_20px_-6px_rgba(0,0,0,0.35)]",
        "focus-within:border-agent-primary/50 focus-within:ring-[3px] focus-within:ring-agent-primary/15",
        className,
      )}
      {...props}
    />
  ),
);
InputGroup.displayName = "InputGroup";

const inputGroupAddonVariants = cva(
  "flex h-auto items-center gap-1.5 text-sm font-medium text-muted-foreground select-none [&_svg]:shrink-0",
  {
    variants: {
      align: {
        "inline-start": "order-first pl-2.5",
        "inline-end": "order-last pr-2.5",
        "block-start": "order-first w-full justify-start px-3 pt-2.5",
        "block-end": "order-last w-full justify-between px-2.5 pb-2.5 pt-1",
      },
    },
    defaultVariants: {
      align: "inline-start",
    },
  },
);

const InputGroupAddon = React.forwardRef<
  HTMLDivElement,
  React.HTMLAttributes<HTMLDivElement> & VariantProps<typeof inputGroupAddonVariants>
>(({ className, align = "inline-start", onClick, ...props }, ref) => (
  <div
    ref={ref}
    role="group"
    data-slot="input-group-addon"
    data-align={align}
    className={cn(inputGroupAddonVariants({ align }), className)}
    onClick={(event) => {
      onClick?.(event);
      if ((event.target as HTMLElement).closest("button, input, select, a")) return;
      const control = event.currentTarget.parentElement?.querySelector<HTMLElement>(
        "[data-slot='input-group-control']",
      );
      control?.focus();
    }}
    {...props}
  />
));
InputGroupAddon.displayName = "InputGroupAddon";

const inputGroupButtonVariants = cva("flex items-center gap-1.5 rounded-full shadow-none", {
  variants: {
    size: {
      xs: "h-7 gap-1 px-2.5 text-xs [&_svg]:h-3.5 [&_svg]:w-3.5",
      sm: "h-8 gap-1.5 px-3 text-xs [&_svg]:h-3.5 [&_svg]:w-3.5",
      "icon-xs": "h-7 w-7 p-0 [&_svg]:h-3.5 [&_svg]:w-3.5",
      "icon-sm": "h-8 w-8 p-0 [&_svg]:h-4 [&_svg]:w-4",
    },
  },
  defaultVariants: {
    size: "sm",
  },
});

export interface InputGroupButtonProps
  extends Omit<ButtonProps, "size">,
    VariantProps<typeof inputGroupButtonVariants> {}

const InputGroupButton = React.forwardRef<HTMLButtonElement, InputGroupButtonProps>(
  ({ className, type = "button", variant = "ghost", size = "sm", ...props }, ref) => (
    <Button
      ref={ref}
      type={type}
      data-size={size}
      variant={variant}
      className={cn(inputGroupButtonVariants({ size }), className)}
      {...props}
    />
  ),
);
InputGroupButton.displayName = "InputGroupButton";

function InputGroupText({ className, ...props }: React.HTMLAttributes<HTMLSpanElement>) {
  return (
    <span
      className={cn(
        "flex items-center gap-1.5 text-xs text-muted-foreground [&_svg]:pointer-events-none [&_svg]:h-3.5 [&_svg]:w-3.5",
        className,
      )}
      {...props}
    />
  );
}

const InputGroupInput = React.forwardRef<HTMLInputElement, React.ComponentProps<typeof Input>>(
  ({ className, ...props }, ref) => (
    <Input
      ref={ref}
      data-slot="input-group-control"
      className={cn(
        "flex-1 rounded-none border-0 bg-transparent shadow-none ring-0 focus-visible:ring-0 focus-visible:ring-offset-0",
        className,
      )}
      {...props}
    />
  ),
);
InputGroupInput.displayName = "InputGroupInput";

const InputGroupTextarea = React.forwardRef<
  HTMLTextAreaElement,
  React.ComponentProps<typeof Textarea>
>(({ className, ...props }, ref) => (
  <Textarea
    ref={ref}
    data-slot="input-group-control"
    className={cn(
      "min-h-0 flex-1 resize-none rounded-none border-0 bg-transparent shadow-none ring-0 focus-visible:ring-0 focus-visible:ring-offset-0",
      className,
    )}
    {...props}
  />
));
InputGroupTextarea.displayName = "InputGroupTextarea";

export {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupText,
  InputGroupInput,
  InputGroupTextarea,
};
