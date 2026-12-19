const Project = require("../models/Project");
const { getDashboard } = require("../controllers/projectMonitoringController");

describe("project dashboard metrics", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test("counts current active statuses and excludes soft-deleted projects", async () => {
    const countResults = [12, 4, 3, 1, 2];
    const filters = [];
    jest.spyOn(Project, "countDocuments").mockImplementation(async (filter) => {
      filters.push(filter);
      return countResults[filters.length - 1];
    });

    const response = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    };
    await getDashboard({}, response);

    expect(response.status).toHaveBeenCalledWith(200);
    expect(response.json.mock.calls[0][0].dashboard).toEqual({
      totalProjects: 12,
      activeProjects: 4,
      completedProjects: 3,
      delayedProjects: 1,
      pendingReviews: 2,
    });
    expect(filters[0]).toEqual({ isDeleted: { $ne: true } });
    expect(filters[1]).toEqual({
      isDeleted: { $ne: true },
      status: { $in: ["Active", "in_progress", "In Progress", "testing", "review", "Under Review"] },
    });
    expect(Project.schema.path("isDeleted")).toBeDefined();
  });
});
