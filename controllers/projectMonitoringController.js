const Project =
  require("../models/Project");

const Task =
  require("../models/taskModel");

const ProjectAnalytics =
  require(
    "../models/ProjectAnalytics"
  );

  exports.createAnalytics =
  async (req, res) => {
    try {
      const analytics =
        await ProjectAnalytics.create(
          req.body
        );

      res.status(201).json({
        success: true,
        message:
          "Project analytics added successfully",
        data: analytics,
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        message:
          error.message,
      });
    }
  };
  
// ============================
// GET DASHBOARD 
// ============================
exports.getDashboard =
  async (req, res) => {
    try {
      const activeStatuses = [
        "Active",
        "in_progress",
        "In Progress",
        "testing",
        "review",
        "Under Review",
      ];
      const completedStatuses = ["completed", "Completed", "Delivered"];
      const activeProjectsFilter = { isDeleted: { $ne: true } };
      const [
        totalProjects,
        activeProjects,
        completedProjects,
        delayedProjects,
        pendingReviews,
      ] = await Promise.all([
        Project.countDocuments(activeProjectsFilter),
        Project.countDocuments({
          ...activeProjectsFilter,
          status: { $in: activeStatuses },
        }),
        Project.countDocuments({
          ...activeProjectsFilter,
          status: { $in: completedStatuses },
        }),
        Project.countDocuments({
          ...activeProjectsFilter,
          status: { $in: ["Delayed", "delayed"] },
        }),
        Project.countDocuments({
          ...activeProjectsFilter,
          reviewStatus: "Pending",
        }),
      ]);

      res.status(200).json({
        success: true,
        dashboard: {
          totalProjects,
          activeProjects,
          completedProjects,
          delayedProjects,
          pendingReviews,
        },
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        message:
          error.message,
      });
    }
  };

// ============================
// GET PROJECT ANALYTICS
// ============================
exports.getAnalytics =
  async (req, res) => {
    try {
      const analytics =
        await ProjectAnalytics.find()
          .populate(
            "projectId",
            "projectName status"
          );

      res.status(200).json({
        success: true,
        count:
          analytics.length,
        data: analytics,
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        message:
          error.message,
      });
    }
  };