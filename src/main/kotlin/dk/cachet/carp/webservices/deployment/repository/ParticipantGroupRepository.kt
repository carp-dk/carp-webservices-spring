package dk.cachet.carp.webservices.deployment.repository

import dk.cachet.carp.webservices.deployment.domain.ParticipantGroup
import org.springframework.data.jpa.repository.JpaRepository
import org.springframework.data.jpa.repository.Modifying
import org.springframework.data.jpa.repository.Query
import org.springframework.stereotype.Repository
import org.springframework.transaction.annotation.Transactional

@Repository
interface ParticipantGroupRepository : JpaRepository<ParticipantGroup, Int> {
    @Query(
        nativeQuery = true,
        value = "SELECT * FROM participant_groups WHERE snapshot->>'studyDeploymentId' = ?1",
    )
    fun findByStudyDeploymentId(studyDeploymentId: String): ParticipantGroup?

    @Query(
        nativeQuery = true,
        value = "SELECT * FROM participant_groups WHERE snapshot->>'studyDeploymentId' in ?1",
    )
    fun findAllByStudyDeploymentIds(studyDeploymentIds: Collection<String>): List<ParticipantGroup>

    // Containment rather than unpacking the participations array, so the GIN index from V16 can serve it.
    @Query(
        nativeQuery = true,
        value =
            "SELECT * FROM participant_groups " +
                "WHERE snapshot -> 'participations' @> " +
                "jsonb_build_array(jsonb_build_object('accountId', CAST(?1 AS text)))",
    )
    fun findAllByAccountId(accountId: String): List<ParticipantGroup>

    @Modifying
    @Transactional
    @Query(
        nativeQuery = true,
        value = "DELETE FROM participant_groups WHERE snapshot->>'studyDeploymentId' in ?1",
    )
    fun deleteByDeploymentIds(ids: Collection<String>)
}
