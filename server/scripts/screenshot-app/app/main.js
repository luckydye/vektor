import { documents, html, onChange, openDocument, records, state, view } from "vektor";

const PROJECTS = "<database-id>";
const STAGES = ["Brief", "Design", "Build", "Delivery"];
const TONES = { "On track": "success", "At risk": "warning", Late: "danger" };

const app = state({ rows: null, stage: "All" });

async function load() {
  const rows = await records(PROJECTS);
  app.rows = rows.toSorted((a, b) => a.properties.Due.localeCompare(b.properties.Due));
}

function addProject() {
  return documents.create({
    parentId: PROJECTS,
    type: "record",
    properties: {
      title: "New project",
      Client: "",
      Lead: "",
      Stage: "Brief",
      Health: "On track",
      Progress: "0",
      Due: new Date().toISOString().slice(0, 10),
    },
  });
}

const formatDue = (date) =>
  new Date(date).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });

const card = ({ id, properties: project }) => html`
  <v-card heading=${project.title} clickable @click=${() => openDocument(id)}>
    <v-badge slot="actions" tone=${TONES[project.Health]}>${project.Health}</v-badge>
    <v-stack gap="3">
      <v-text muted small>${project.Client}</v-text>
      <v-progress value=${project.Progress} max="100" label="Progress"></v-progress>
      <v-row spread>
        <v-text small>${project.Lead}</v-text>
        <v-text muted small>${project.Stage} · ${formatDue(project.Due)}</v-text>
      </v-row>
    </v-stack>
  </v-card>
`;

view("client-projects", () => {
  if (!app.rows) return html`<v-spinner></v-spinner>`;
  const withHealth = (health) =>
    app.rows.filter((row) => row.properties.Health === health).length;
  const shown = app.rows.filter(
    (row) => app.stage === "All" || row.properties.Stage === app.stage,
  );
  const next = app.rows[0];

  return html`
    <v-page heading="Client projects" wide>
      <v-tabs
        slot="actions"
        .tabs=${["All", ...STAGES]}
        value=${app.stage}
        @change=${(event) => (app.stage = event.target.value)}
      ></v-tabs>
      <v-button slot="actions" variant="primary" @click=${addProject}>New project</v-button>
      <v-stack gap="6">
        <v-grid column="12rem">
          <v-stat label="Active projects" value=${app.rows.length}></v-stat>
          <v-stat label="On track" value=${withHealth("On track")} tone="success"></v-stat>
          <v-stat label="At risk" value=${withHealth("At risk")} tone="warning"></v-stat>
          <v-stat
            label="Next due"
            value=${next ? formatDue(next.properties.Due) : "None"}
          ></v-stat>
        </v-grid>
        <v-grid column="18rem">${shown.map(card)}</v-grid>
      </v-stack>
    </v-page>
  `;
});

onChange(load);
await load();
