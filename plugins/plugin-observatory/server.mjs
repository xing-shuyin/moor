export default {
  async activate(host) {
    host.telemetry.health("self", () => true);
    host.http.handle("GET", "/overview", async () => {
      const snap = host.telemetry.snapshot();
      const jobs = await host.jobs.list();
      return { body: { metrics: snap.metrics, health: snap.health, jobs } };
    });
  },
};
