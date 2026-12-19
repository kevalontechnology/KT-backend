const Project =
  require("../models/Project");
const { notifyNewAssignments } = require("../utils/assignmentNotifications");

const ProjectMilestone =
  require(
    "../models/ProjectMilestone"
  );

const ProjectStatusLog =
  require(
    "../models/ProjectStatusLog"
  );

const ProjectDocument =
  require(
    "../models/ProjectDocument"
  );

const getProjectProgressForStatus = (status) => {
  switch (status) {
    case "Planning":
      return 10;
    case "In Progress":
      return 40;
    case "On Hold":
      return 50;
    case "Review":
      return 75;
    case "Completed":
      return 100;
    default:
      return null;
  }
};

const applyProgressFromStatus = (projectData) => {
  if (!projectData || !projectData.status) {
    return projectData;
  }

  const autoProgress = getProjectProgressForStatus(projectData.status);
  if (autoProgress !== null) {
    projectData.progress = autoProgress;
  }

  return projectData;
};

// ======================
// PROJECT CONTROLLERS
// ======================

// CREATE PROJECT
exports.createProject =
  async (req, res) => {
    try {

      // Find Last Project
      const lastProject =
        await Project.findOne()
          .sort({
            createdAt: -1,
          });

      let projectCode =
        "PR1";

      // Generate Next Code
      if (
        lastProject &&
        lastProject.projectCode
      ) {
        const lastNumber =
          parseInt(
            lastProject.projectCode.replace(
              "PR",
              ""
            )
          ) || 0;

        projectCode =
          `PR${lastNumber + 1}`;
      }

      const projectPayload = applyProgressFromStatus({
        ...req.body,
        projectCode,
      });

      // Create Project
      const project =
        await Project.create(projectPayload);

      await notifyNewAssignments({ after: (project.employees || []).map((id) => ({ id, kind: "employee" })), action: "PROJECT_EMPLOYEE_ASSIGNED", entityType: "Project", recordId: project._id, recordName: project.projectName });
      await notifyNewAssignments({ after: (project.teamMembers || []).map((id) => ({ id, kind: "user" })), action: "PROJECT_EMPLOYEE_ASSIGNED", entityType: "Project", recordId: project._id, recordName: project.projectName });
      await notifyNewAssignments({ after: (project.interns || []).map((id) => ({ id, kind: "user" })), action: "PROJECT_INTERN_ASSIGNED", entityType: "Project", recordId: project._id, recordName: project.projectName });
      await notifyNewAssignments({
        after: [
          ...(project.teamLeadUser ? [{ id: project.teamLeadUser, kind: "user" }] : []),
          ...(project.teamLeadEmployee ? [{ id: project.teamLeadEmployee, kind: "employee" }] : []),
          ...(project.teamLead ? [{ id: project.teamLead, kind: "user" }] : []),
        ],
        action: "PROJECT_TEAM_LEAD_ASSIGNED", entityType: "Project", recordId: project._id, recordName: project.projectName,
      });

      res.status(201).json({
        success: true,
        message:
          "Project created successfully",
        data: project,
      });

    } catch (error) {
      res.status(500).json({
        success: false,
        message:
          error.message,
      });
    }
  };


// GET ALL PROJECTS
exports.getProjects =
  async (req, res) => {
    try {
      const projects = 
        await Project.find({
          isDeleted: { $ne: true },
        })
          .populate(
            "projectManager",
            "name email"
          )
          .populate(
            "teamLead",
            "name email"
          )
          .populate(
            "teamMembers",
            "name email role"
          );

      res.status(200).json({
        success: true,
        data: projects,
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        message: error.message,
      });
    }
  };


// GET PROJECT DETAILS
exports.getProjectDetails =
  async (req, res) => {
    try {
      const project =
        await Project.findById(
          req.params.id
        )
          .populate(
            "projectManager"
          )
          .populate(
            "teamLead"
          )
          .populate(
            "teamMembers"
          );

      if (!project) {
        return res
          .status(404)
          .json({
            success: false,
            message:
              "Project not found",
          });
      }

      res.status(200).json({
        success: true,
        data: project,
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        message: error.message,
      });
    }
  };


// UPDATE PROJECT
exports.updateProject =
  async (req, res) => {
    try {
      const updatePayload = applyProgressFromStatus({ ...req.body });
      const previousProject = await Project.findById(req.params.id);

      const project =
        await Project.findByIdAndUpdate(
          req.params.id,
          updatePayload,
          { new: true }
        );

      if (project) {
        await notifyNewAssignments({
          before: (previousProject?.employees || []).map((id) => ({ id, kind: "employee" })),
          after: (project.employees || []).map((id) => ({ id, kind: "employee" })),
          action: "PROJECT_EMPLOYEE_ASSIGNED", entityType: "Project", recordId: project._id, recordName: project.projectName,
        });
        await notifyNewAssignments({
          before: (previousProject?.teamMembers || []).map((id) => ({ id, kind: "user" })),
          after: (project.teamMembers || []).map((id) => ({ id, kind: "user" })),
          action: "PROJECT_EMPLOYEE_ASSIGNED", entityType: "Project", recordId: project._id, recordName: project.projectName,
        });
        await notifyNewAssignments({
          before: (previousProject?.interns || []).map((id) => ({ id, kind: "user" })),
          after: (project.interns || []).map((id) => ({ id, kind: "user" })),
          action: "PROJECT_INTERN_ASSIGNED", entityType: "Project", recordId: project._id, recordName: project.projectName,
        });
        await notifyNewAssignments({
          before: [
            ...(previousProject?.teamLeadUser ? [{ id: previousProject.teamLeadUser, kind: "user" }] : []),
            ...(previousProject?.teamLeadEmployee ? [{ id: previousProject.teamLeadEmployee, kind: "employee" }] : []),
            ...(previousProject?.teamLead ? [{ id: previousProject.teamLead, kind: "user" }] : []),
          ],
          after: [
            ...(project.teamLeadUser ? [{ id: project.teamLeadUser, kind: "user" }] : []),
            ...(project.teamLeadEmployee ? [{ id: project.teamLeadEmployee, kind: "employee" }] : []),
            ...(project.teamLead ? [{ id: project.teamLead, kind: "user" }] : []),
          ],
          action: "PROJECT_TEAM_LEAD_ASSIGNED", entityType: "Project", recordId: project._id, recordName: project.projectName,
        });
      }

      res.status(200).json({
        success: true,
        message:
          "Project updated successfully",
        data: project,
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        message: error.message,
      });
    }
  };


// DELETE PROJECT
exports.deleteProject =
  async (req, res) => {
    try {
      await Project.findByIdAndUpdate(
        req.params.id,
        {
          isDeleted: true,
        }
      );

      res.status(200).json({
        success: true,
        message:
          "Project deleted successfully",
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        message: error.message,
      });
    }
  };


// UPDATE PROJECT STATUS
exports.updateProjectStatus =
  async (req, res) => {
    try {
      const {
        status,
        remarks,
        updatedBy,
      } = req.body;

      const project =
        await Project.findById(
          req.params.id
        );

      if (!project) {
        return res
          .status(404)
          .json({
            success: false,
            message:
              "Project not found",
          });
      }

      const oldStatus =
        project.status;

      project.status =
        status;

      const autoProgress = getProjectProgressForStatus(status);
      if (autoProgress !== null) {
        project.progress = autoProgress;
      }

      await project.save();

      await ProjectStatusLog.create(
        {
          projectId:
            project._id,
          oldStatus,
          newStatus:
            status,
          remarks,
          updatedBy,
        }
      );

      res.status(200).json({
        success: true,
        message:
          "Project status updated successfully",
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        message: error.message,
      });
    }
  };



// ======================
// MILESTONE CONTROLLERS
// ======================

// CREATE MILESTONE
exports.createMilestone =
  async (req, res) => {
    try {
      const milestone =
        await ProjectMilestone.create(
          req.body
        );

      res.status(201).json({
        success: true,
        message:
          "Milestone created successfully",
        data: milestone,
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        message: error.message,
      });
    }
  };


// GET MILESTONES
exports.getMilestones =
  async (req, res) => {
    try {
      const milestones =
        await ProjectMilestone.find({
          projectId:
            req.params.projectId,
        });

      res.status(200).json({
        success: true,
        data: milestones,
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        message: error.message,
      });
    }
  };



// ======================
// DOCUMENT CONTROLLERS
// ======================

// CREATE DOCUMENT
exports.uploadDocument =
  async (req, res) => {
    try {
      const document =
        await ProjectDocument.create(
          req.body
        );

      res.status(201).json({
        success: true,
        message:
          "Document uploaded successfully",
        data: document,
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        message: error.message,
      });
    }
  };


// GET DOCUMENTS
exports.getDocuments =
  async (req, res) => {
    try {
      const documents =
        await ProjectDocument.find({
          projectId:
            req.params.projectId,
        });

      res.status(200).json({
        success: true,
        data: documents,
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        message: error.message,
      });
    }
  };



// ======================
// STATUS LOG CONTROLLERS
// ======================

// GET STATUS LOGS
exports.getStatusLogs =
  async (req, res) => {
    try {
      const logs =
        await ProjectStatusLog.find({
          projectId:
            req.params.projectId,
        }).populate(
          "updatedBy"
        );

      res.status(200).json({
        success: true,
        data: logs,
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        message: error.message,
      });
    }
  };