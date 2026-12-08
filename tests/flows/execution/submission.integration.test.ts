import { describe } from 'vitest';
import { dbUrl } from '../../support/disposable-postgres.fixture.ts';
import { acceptedSubmissionTests } from './submission-acceptance.fixture.ts';
import { rejectedSubmissionTests } from './submission-rejection.fixture.ts';
import { noProviderSubmissionTests } from './submission-no-provider.fixture.ts';
import { useSubmissionServer } from './submission.fixture.ts';

describe.skipIf(!dbUrl)('CLI submission through HTTP and PostgreSQL', () => {
  const server = useSubmissionServer();
  rejectedSubmissionTests(server, acceptedSubmissionTests(server));
});

describe.skipIf(!dbUrl)('CLI submission to a server with no AI provider', () => {
  noProviderSubmissionTests(useSubmissionServer({ executionModels: [] }));
});
