import React, { type FormEventHandler, type ReactNode, type Ref } from "react";
import { IconCheck } from "../icons.js";

interface PromptCardProps {
  label: string;
  heading: ReactNode;
  headingAside?: ReactNode;
  steps?: ReactNode;
  children: ReactNode;
  secondaryAction?: ReactNode;
  actions?: ReactNode;
  error?: string;
  bodyRef?: Ref<HTMLDivElement>;
  onSubmit?: FormEventHandler<HTMLElement>;
}

export function PromptCard({
  label, heading, headingAside, steps, children, secondaryAction, actions, error, bodyRef, onSubmit,
}: PromptCardProps) {
  const Card = onSubmit ? "form" : "section";
  return (
    <Card className="user-question-form" aria-label={label} onSubmit={onSubmit}>
      <div className="question-heading">
        <strong>{heading}</strong>
        {headingAside != null && <span>{headingAside}</span>}
      </div>
      {steps}
      <div ref={bodyRef} className="question-body">{children}</div>
      <div className="question-footer">
        {error && <span role="alert">{error}</span>}
        {secondaryAction}
        <div className="question-navigation">{actions}</div>
      </div>
    </Card>
  );
}

export function PromptOption({
  name, index, checked, multiple, onChange, children,
}: {
  name: string;
  index: number;
  checked: boolean;
  multiple?: boolean;
  onChange: () => void;
  children: ReactNode;
}) {
  return (
    <label className="question-option">
      <input type={multiple ? "checkbox" : "radio"} name={name} checked={checked} onChange={onChange} />
      <span className="question-number" aria-hidden="true">{checked ? <IconCheck size={12} /> : index + 1}</span>
      <span className="question-choice-text">{children}</span>
    </label>
  );
}
