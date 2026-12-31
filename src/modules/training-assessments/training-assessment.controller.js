import trainingAssessmentService from './training-assessment.service.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { ApiResponse } from '../../utils/ApiResponse.js';

/**
 * @desc    List client training assessment history
 * @route   GET /api/v1/clients/:id/training-assessments
 * @access  Private (Trainer / Admin, owning trainer only)
 */
export const listTrainingAssessments = asyncHandler(async (req, res) => {
    const trainerId = req.user.id;
    const clientId = req.params.id;

    const assessments = await trainingAssessmentService.listTrainingAssessments(
        clientId,
        trainerId
    );

    res.status(200).json(
        new ApiResponse(
            200,
            { assessments },
            'Training assessments retrieved successfully'
        )
    );
});

/**
 * @desc    Get one training assessment
 * @route   GET /api/v1/clients/:id/training-assessments/:assessmentId
 * @access  Private (Trainer / Admin, owning trainer only)
 */
export const getTrainingAssessmentById = asyncHandler(async (req, res) => {
    const trainerId = req.user.id;
    const clientId = req.params.id;
    const { assessmentId } = req.params;

    const assessment = await trainingAssessmentService.getTrainingAssessmentById(
        clientId,
        assessmentId,
        trainerId
    );

    res.status(200).json(
        new ApiResponse(
            200,
            { assessment },
            'Training assessment retrieved successfully'
        )
    );
});

/**
 * @desc    Create a draft training assessment
 * @route   POST /api/v1/clients/:id/training-assessments
 * @access  Private (Trainer / Admin, owning trainer only)
 */
export const createTrainingAssessmentDraft = asyncHandler(async (req, res) => {
    const trainerId = req.user.id;
    const clientId = req.params.id;

    const assessment = await trainingAssessmentService.createTrainingAssessmentDraft(
        clientId,
        req.body,
        trainerId
    );

    res.status(201).json(
        new ApiResponse(
            201,
            { assessment },
            'Training assessment draft created successfully'
        )
    );
});

/**
 * @desc    Update a draft training assessment
 * @route   PATCH /api/v1/clients/:id/training-assessments/:assessmentId
 * @access  Private (Trainer / Admin, owning trainer only)
 */
export const updateTrainingAssessmentDraft = asyncHandler(async (req, res) => {
    const trainerId = req.user.id;
    const clientId = req.params.id;
    const { assessmentId } = req.params;

    const assessment = await trainingAssessmentService.updateTrainingAssessmentDraft(
        clientId,
        assessmentId,
        req.body,
        trainerId
    );

    res.status(200).json(
        new ApiResponse(
            200,
            { assessment },
            'Training assessment draft updated successfully'
        )
    );
});

/**
 * @desc    Delete a draft training assessment
 * @route   DELETE /api/v1/clients/:id/training-assessments/:assessmentId
 * @access  Private (Trainer / Admin, owning trainer only)
 */
export const deleteTrainingAssessmentDraft = asyncHandler(async (req, res) => {
    const trainerId = req.user.id;
    const clientId = req.params.id;
    const { assessmentId } = req.params;

    const result = await trainingAssessmentService.deleteTrainingAssessmentDraft(
        clientId,
        assessmentId,
        trainerId
    );

    res.status(200).json(
        new ApiResponse(200, result, 'Training assessment draft deleted successfully')
    );
});

/**
 * @desc    Complete a draft training assessment
 * @route   POST /api/v1/clients/:id/training-assessments/:assessmentId/complete
 * @access  Private (Trainer / Admin, owning trainer only)
 */
export const completeTrainingAssessment = asyncHandler(async (req, res) => {
    const trainerId = req.user.id;
    const clientId = req.params.id;
    const { assessmentId } = req.params;

    const assessment = await trainingAssessmentService.completeTrainingAssessment(
        clientId,
        assessmentId,
        req.body,
        trainerId
    );

    res.status(200).json(
        new ApiResponse(200, { assessment }, 'Training assessment completed successfully')
    );
});

/**
 * @desc    Create a correction draft from a completed training assessment
 * @route   POST /api/v1/clients/:id/training-assessments/:assessmentId/corrections
 * @access  Private (Trainer / Admin, owning trainer only)
 */
export const createTrainingAssessmentCorrection = asyncHandler(async (req, res) => {
    const trainerId = req.user.id;
    const clientId = req.params.id;
    const { assessmentId } = req.params;

    const assessment = await trainingAssessmentService.createTrainingAssessmentCorrection(
        clientId,
        assessmentId,
        req.body,
        trainerId
    );

    res.status(201).json(
        new ApiResponse(
            201,
            { assessment },
            'Training assessment correction draft created successfully'
        )
    );
});
