export const clientStyles = `
.squid-deploy {
  display: flex;
  flex-direction: column;
  gap: 14px;
  color: var(--color-text-primary, #1f2328);
  font-size: 13px;
  line-height: 1.5;
}

.squid-deploy__title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
}

.squid-deploy__intro,
.squid-deploy__muted {
  margin: 0;
  color: var(--color-text-secondary, #59636e);
}

.squid-deploy__card {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px 16px;
  border: 1px solid var(--color-border, rgba(128, 128, 128, 0.25));
  border-radius: 10px;
  background: var(--color-surface-secondary, rgba(128, 128, 128, 0.05));
}

.squid-deploy__summary-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.squid-deploy__summary-name {
  font-weight: 600;
}

.squid-deploy__badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 500;
  background: rgba(128, 128, 128, 0.14);
  color: var(--color-text-primary, inherit);
}

.squid-deploy__badge--ok {
  background: rgba(26, 127, 55, 0.14);
  color: #1a7f37;
}

.squid-deploy__badge--warn {
  background: rgba(154, 103, 0, 0.14);
  color: #9a6700;
}

.squid-deploy__meta {
  display: grid;
  grid-template-columns: minmax(110px, auto) 1fr;
  gap: 6px 12px;
  margin: 0;
}

.squid-deploy__meta dt {
  color: var(--color-text-secondary, #59636e);
}

.squid-deploy__meta dd {
  margin: 0;
  word-break: break-all;
}

.squid-deploy__form {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.squid-deploy__field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.squid-deploy__label {
  font-weight: 500;
}

.squid-deploy__input,
.squid-deploy__select {
  width: 100%;
  box-sizing: border-box;
  padding: 7px 10px;
  border: 1px solid var(--color-border, rgba(128, 128, 128, 0.35));
  border-radius: 6px;
  background: var(--color-surface, transparent);
  color: inherit;
  font: inherit;
}

.squid-deploy__hint {
  font-size: 12px;
  color: var(--color-text-secondary, #59636e);
}

.squid-deploy__actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.squid-deploy__btn {
  padding: 6px 12px;
  border: 1px solid var(--color-border, rgba(128, 128, 128, 0.35));
  border-radius: 6px;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
}

.squid-deploy__btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.squid-deploy__btn--primary {
  border-color: var(--color-accent, #2563eb);
  background: var(--color-accent, #2563eb);
  color: #ffffff;
}

.squid-deploy__btn--danger {
  border-color: rgba(207, 34, 46, 0.45);
  color: #cf222e;
}

.squid-deploy__error {
  margin: 0;
  padding: 8px 10px;
  border-radius: 6px;
  border: 1px solid rgba(207, 34, 46, 0.35);
  background: rgba(207, 34, 46, 0.08);
  color: #cf222e;
}

.squid-deploy__success {
  margin: 0;
  padding: 8px 10px;
  border-radius: 6px;
  border: 1px solid rgba(26, 127, 55, 0.35);
  background: rgba(26, 127, 55, 0.08);
  color: #1a7f37;
}
`;
