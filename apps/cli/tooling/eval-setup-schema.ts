import { format } from 'prettier';
import { evaluationAuthoringJsonSchema, evaluationSchemaUrl } from '@malm/eval-contracts';

/** The eval.json JSON Schema, shared by the CLI artifact and the docs site. */
export const renderEvalSetupSchema = async (): Promise<string> =>
  format(
    JSON.stringify({
      $id: evaluationSchemaUrl,
      ...evaluationAuthoringJsonSchema(),
    }),
    { parser: 'json', printWidth: 100 },
  );
