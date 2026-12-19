import prisma from '@/services/prisma.service';
import { listScenarioFiles, loadScenarioFile } from '../../../simulator/scenario';
import { runScenario } from '../../../simulator/engine';
import { formatFull } from '../../../simulator/report';
import { uninstallStubs } from '../../../simulator/stubs';

// Every simulator scenario (nexus/simulator/scenarios/**/*.yaml) is also a
// test, so `yarn test` / CI fails when a change breaks a documented
// assignment behaviour. On failure the full simulated timeline is printed.
// Runs against nexus_test like every other suite (the simulator CLI uses its
// own nexus_sim database).

describe('Complaint assignment simulator scenarios', () => {
  afterAll(async () => {
    uninstallStubs();
    await prisma.$disconnect();
  });

  for (const file of listScenarioFiles()) {
    const { scenario } = loadScenarioFile(file);
    it(`${scenario.id ?? ''} ${scenario.name}`.trim(), async () => {
      const result = await runScenario(scenario, file);
      if (!result.passed) throw new Error(`\n${formatFull(result)}`);
    }, 60_000);
  }
});
