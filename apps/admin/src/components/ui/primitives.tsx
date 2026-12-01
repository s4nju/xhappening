import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils';

// --- shadcn/ui dark-wire Button ---
const buttonVariants = cva(
  'inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-[2px] wire-mono text-xs font-semibold uppercase tracking-wider transition-colors cursor-pointer disabled:pointer-events-none disabled:opacity-45',
  {
    variants: {
      variant: {
        default: 'bg-[#FF3B1D] text-white hover:bg-[#e5351a]',
        lime: 'bg-[#D9FF00] text-[#0A0A0B] hover:bg-[#c8eb00]',
        emerald: 'bg-[#10B981] text-[#0A0A0B] hover:bg-[#0ea371]',
        outline:
          'border border-[#26262C] bg-[#111114] text-[#F4F4F5] hover:border-[#F4F4F5]/40 hover:bg-[#1A1A1F]',
        ghost: 'text-[#9CA3AF] hover:text-[#F4F4F5] hover:bg-[#1A1A1F]',
        danger:
          'border border-[#EF4444]/60 bg-[#EF4444]/15 text-[#EF4444] hover:bg-[#EF4444]/25',
      },
      size: {
        sm: 'h-7 px-2.5 text-[11px]',
        md: 'h-8 px-3 text-xs',
        lg: 'h-10 px-4 text-xs',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'md',
    },
  },
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {}

export function Button({ className, variant, size, ...props }: ButtonProps) {
  return <button className={cn(buttonVariants({ variant, size }), className)} {...props} />;
}

// --- shadcn/ui dark-wire Badge ---
const badgeVariants = cva(
  'inline-flex items-center gap-1 rounded-[2px] wire-mono text-[10px] font-semibold uppercase tracking-wider px-1.5 py-0.5 border whitespace-nowrap',
  {
    variants: {
      variant: {
        default: 'border-[#26262C] bg-[#1A1A1F] text-[#E4E4E7]',
        primary: 'border-[#FF3B1D] bg-[#FF3B1D] text-white',
        lime: 'border-[#D9FF00] bg-[#D9FF00] text-[#0A0A0B]',
        emerald: 'border-[#10B981]/50 bg-[#10B981]/10 text-[#10B981]',
        warn: 'border-[#F59E0B]/50 bg-[#F59E0B]/10 text-[#F59E0B]',
        danger: 'border-[#EF4444]/60 bg-[#EF4444]/15 text-[#EF4444]',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  },
);

export interface BadgeProps
  extends React.HTMLAttributes<HTMLSpanElement>,
    VariantProps<typeof badgeVariants> {}

export function Badge({ className, variant, ...props }: BadgeProps) {
  return <span className={cn(badgeVariants({ variant }), className)} {...props} />;
}

// --- Input / Textarea / Select / Label ---
export function Label({ className, ...props }: React.LabelHTMLAttributes<HTMLLabelElement>) {
  return (
    <label
      className={cn(
        'block wire-mono text-[10px] uppercase tracking-wider text-[#9CA3AF] mb-1',
        className,
      )}
      {...props}
    />
  );
}

export function Input({ className, ...props }: React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      className={cn(
        'w-full rounded-[2px] border border-[#26262C] bg-[#0A0A0B] px-2.5 py-1.5 text-sm text-[#F4F4F5] placeholder:text-[#71717A] focus:border-[#FF3B1D] focus:outline-none',
        className,
      )}
      {...props}
    />
  );
}

export function Textarea({
  className,
  ...props
}: React.TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return (
    <textarea
      className={cn(
        'w-full rounded-[2px] border border-[#26262C] bg-[#0A0A0B] px-2.5 py-2 text-sm text-[#F4F4F5] placeholder:text-[#71717A] focus:border-[#FF3B1D] focus:outline-none leading-relaxed',
        className,
      )}
      {...props}
    />
  );
}

export function Select({ className, ...props }: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select
      className={cn(
        'w-full rounded-[2px] border border-[#26262C] bg-[#0A0A0B] px-2.5 py-1.5 text-sm text-[#F4F4F5] focus:border-[#FF3B1D] focus:outline-none',
        className,
      )}
      {...props}
    />
  );
}

// --- Switch (Autopilot Toggle) ---
export function Switch({
  checked,
  onCheckedChange,
  disabled,
  label,
}: {
  checked: boolean;
  onCheckedChange: (next: boolean) => void;
  disabled?: boolean;
  label?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onCheckedChange(!checked)}
      className={cn(
        'relative inline-flex h-5 w-9 shrink-0 items-center rounded-[2px] border transition-colors cursor-pointer disabled:opacity-50',
        checked
          ? 'border-[#D9FF00] bg-[#D9FF00]/25'
          : 'border-[#26262C] bg-[#0A0A0B]',
      )}
    >
      <span
        className={cn(
          'inline-block h-3.5 w-3.5 rounded-[1px] transition-transform',
          checked ? 'translate-x-4 bg-[#D9FF00]' : 'translate-x-0.5 bg-[#71717A]',
        )}
      />
    </button>
  );
}

export function Panel({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn('rounded-[2px] border border-[#26262C] bg-[#111114]', className)}
      {...props}
    />
  );
}
