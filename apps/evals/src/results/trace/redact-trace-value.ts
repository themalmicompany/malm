import { runtimeValueSchema, type RuntimeValue } from '@malm/contracts';
import { createDiagnosticRedactor } from '../../evidence/utils/diagnostic-redactor.ts';
import { EVALUATION_REDACTION_TEXT } from '../../evidence/redaction.constants.ts';

const sensitiveKey =
  /(?:token|password|secret|api.*key|credential|private.*key|[_-]pat)$|^(?:authorization|cookie|pat)$/iu;

export const createTraceValueRedactor = (secrets: string[]) => {
  const redactString = createDiagnosticRedactor(secrets);

  return (value: RuntimeValue): string => {
    const parsed = runtimeValueSchema.parse(value);
    return typeof parsed === 'string'
      ? redactString(parsed)
      : JSON.stringify(
          parsed,
          (key, item: RuntimeValue) => {
            const parsedItem = runtimeValueSchema.parse(item);
            return sensitiveKey.test(key)
              ? EVALUATION_REDACTION_TEXT
              : typeof parsedItem === 'string'
                ? redactString(parsedItem)
                : parsedItem;
          },
          2,
        );
  };
};
