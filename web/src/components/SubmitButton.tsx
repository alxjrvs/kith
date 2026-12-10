import type { ReactNode } from "react";
import { Button, type ButtonVariant } from "@srdtown/ui/react/button";

/**
 * A form's submit button: the kit's button, plus a hidden native one in front
 * of it. The kit's button is a custom element, which a browser doesn't count
 * as the form's default button, so without the native one Enter in a field
 * would stop submitting (or would submit while the button is disabled).
 */
export function SubmitButton({
  variant,
  disabled = false,
  children,
}: {
  variant?: ButtonVariant;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <>
      <button type="submit" className="visually-hidden" tabIndex={-1} aria-hidden="true" disabled={disabled} />
      {variant ? (
        <Button variant={variant} type="submit" disabled={disabled}>
          {children}
        </Button>
      ) : (
        <Button type="submit" disabled={disabled}>
          {children}
        </Button>
      )}
    </>
  );
}
