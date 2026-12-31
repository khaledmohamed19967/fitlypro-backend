import clientAssessmentService from './client-assessment.service.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { ApiResponse } from '../../utils/ApiResponse.js';

/**
 * @desc    List client assessment history
 * @route   GET /api/v1/clients/:id/assessments
 * @access  Private (Trainer / Admin, owning trainer only)
 */
export const listClientAssessments = asyncHandler(async (req, res) => {
    const trainerId = req.user.id;
    const clientId = req.params.id;

    const assessments = await clientAssessmentService.listClientAssessments(
        clientId,
        trainerId
    );

    res.status(200).json(
        new ApiResponse(
            200,
            { assessments },
            'Assessments retrieved successfully'
        )
    );
});

/**
 * @desc    Get one client assessment
 * @route   GET /api/v1/clients/:id/assessments/:assessmentId
 * @access  Private (Trainer / Admin, owning trainer only)
 */
export const getClientAssessmentById = asyncHandler(async (req, res) => {
    const trainerId = req.user.id;
    const clientId = req.params.id;
    const { assessmentId } = req.params;

    const assessment = await clientAssessmentService.getClientAssessmentById(
        clientId,
        assessmentId,
        trainerId
    );

    res.status(200).json(
        new ApiResponse(200, { assessment }, 'Assessment retrieved successfully')
    );
});

/**
 * @desc    Create a draft client assessment
 * @route   POST /api/v1/clients/:id/assessments
 * @access  Private (Trainer / Admin, owning trainer only)
 */
export const createClientAssessmentDraft = asyncHandler(async (req, res) => {
    const trainerId = req.user.id;
    const clientId = req.params.id;

    const assessment = await clientAssessmentService.createClientAssessmentDraft(
        clientId,
        req.body,
        trainerId
    );

    res.status(201).json(
        new ApiResponse(201, { assessment }, 'Assessment draft created successfully')
    );
});

/**
 * @desc    Update a draft client assessment
 * @route   PATCH /api/v1/clients/:id/assessments/:assessmentId
 * @access  Private (Trainer / Admin, owning trainer only)
 */
export const updateClientAssessmentDraft = asyncHandler(async (req, res) => {
    const trainerId = req.user.id;
    const clientId = req.params.id;
    const { assessmentId } = req.params;

    const assessment = await clientAssessmentService.updateClientAssessmentDraft(
        clientId,
        assessmentId,
        req.body,
        trainerId
    );

    res.status(200).json(
        new ApiResponse(200, { assessment }, 'Assessment draft updated successfully')
    );
});

/**
 * @desc    Delete a draft client assessment
 * @route   DELETE /api/v1/clients/:id/assessments/:assessmentId
 * @access  Private (Trainer / Admin, owning trainer only)
 */
export const deleteClientAssessmentDraft = asyncHandler(async (req, res) => {
    const trainerId = req.user.id;
    const clientId = req.params.id;
    const { assessmentId } = req.params;

    const result = await clientAssessmentService.deleteClientAssessmentDraft(
        clientId,
        assessmentId,
        trainerId
    );

    res.status(200).json(
        new ApiResponse(200, result, 'Assessment draft deleted successfully')
    );
});

/**
 * @desc    Complete a draft client assessment
 * @route   POST /api/v1/clients/:id/assessments/:assessmentId/complete
 * @access  Private (Trainer / Admin, owning trainer only)
 */
export const completeClientAssessment = asyncHandler(async (req, res) => {
    const trainerId = req.user.id;
    const clientId = req.params.id;
    const { assessmentId } = req.params;

    const assessment = await clientAssessmentService.completeClientAssessment(
        clientId,
        assessmentId,
        req.body,
        trainerId
    );

    res.status(200).json(
        new ApiResponse(200, { assessment }, 'Assessment completed successfully')
    );
});

/**
 * @desc    Create a correction draft from a completed assessment
 * @route   POST /api/v1/clients/:id/assessments/:assessmentId/corrections
 * @access  Private (Trainer / Admin, owning trainer only)
 */
export const createClientAssessmentCorrection = asyncHandler(async (req, res) => {
    const trainerId = req.user.id;
    const clientId = req.params.id;
    const { assessmentId } = req.params;

    const assessment = await clientAssessmentService.createClientAssessmentCorrection(
        clientId,
        assessmentId,
        req.body,
        trainerId
    );

    res.status(201).json(
        new ApiResponse(
            201,
            { assessment },
            'Assessment correction draft created successfully'
        )
    );
});
