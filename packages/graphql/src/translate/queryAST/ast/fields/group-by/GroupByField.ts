/*
 * Copyright (c) "Neo4j"
 * Neo4j Sweden AB [http://neo4j.com]
 */

import type { Clause, Expr, Variable } from "@neo4j/cypher-builder";
import Cypher from "@neo4j/cypher-builder";
import { wrapSubqueriesInCypherCalls } from "../../../utils/wrap-subquery-in-calls";
import { QueryASTContext } from "../../QueryASTContext";
import type { QueryASTNode } from "../../QueryASTNode";
import { Field } from "../Field";
import type { Pagination } from "../../pagination/Pagination";
import type { Sort, SortField } from "../../sort/Sort";
import { OperationField } from "../OperationField";
import { CypherAttributeOperation } from "../../operations/CypherAttributeOperation";

export class GroupByField extends Field {
    private by: string[];

    private nodeFields: Field[] = [];
    private valuesFields: Field[] = [];
    private edgeFields: Field[] = []; // TODO: merge with attachedTo?
    private aggregationField: Field | undefined;

    protected pagination: Pagination | undefined;
    protected sortFields: Array<{ node: Sort[]; edge: Sort[] }> = [];

    private resultVariable = new Cypher.Variable();

    constructor({ alias, by }: { alias: string; by: string[] }) {
        super(alias);
        this.by = by;
    }

    public print(): string {
        return `${super.print()} [${this.by.join(",")}]`;
    }

    public getProjectionField(_variable: Variable): string | Record<string, Expr> {
        return {
            [this.alias]: this.resultVariable,
        };
    }

    public setNodeFields(fields: Field[]) {
        this.nodeFields = fields;
    }
    public setValuesFields(fields: Field[]) {
        this.valuesFields = fields;
    }

    public setEdgeFields(fields: Field[]) {
        this.edgeFields = fields;
    }
    public setAggregationField(fields: Field) {
        this.aggregationField = fields;
    }

    public addPagination(pagination: Pagination): void {
        this.pagination = pagination;
    }

    public addSort(sortElement: { node: Sort[]; edge: Sort[] }): void {
        this.sortFields.push(sortElement);
    }

    public getChildren(): QueryASTNode[] {
        return [
            ...this.nodeFields,
            ...this.edgeFields,
            ...(this.aggregationField ? [this.aggregationField] : []),
            ...this.valuesFields,
            ...(this.pagination ? [this.pagination] : []),
        ];
    }

    public getSubqueries(context: QueryASTContext): Clause[] {
        if (!context.target) {
            throw new Error("Invalid target");
        }

        const valuesProjectionMap = this.createProjectionMapForValues(context as QueryASTContext<Cypher.Node>);

        // const nodeAndEdgeSubqueries = wrapSubqueriesInCypherCalls(
        //     context,
        //     [...this.nodeFields, ...this.edgeFields],
        //     [context.target]
        // );

        const subqueriesForGroupByField = wrapSubqueriesInCypherCalls(
            context,
            this.nodeFields.filter((f) => this.by.includes(f.alias)),
            [context.target]
        );

        const nodeAndEdgeSubqueriesExceptGroupByField = wrapSubqueriesInCypherCalls(
            context,
            [...this.nodeFields.filter((f) => !this.by.includes(f.alias)), ...this.edgeFields],
            [context.target]
        );

        const edgeProjectionMap = this.createProjectionMapForEdge(context as QueryASTContext<Cypher.Node>);
        const groupByFields: Array<[Cypher.Expr, string]> = this.by.map((prop) => {
            if (!context.target) {
                throw new Error("target not available");
            }
            const isComputed = this.nodeFields.find((f) => f.alias === prop)?.getProjectionField(context.target);
            if (isComputed && typeof isComputed !== "string" && isComputed[prop]) {
                return [isComputed[prop], prop];
            }

            return [context.target.property(prop), prop];
        });

        // =====================
        // const { prePaginationSubqueries, postPaginationSubqueries } = this.getPreAndPostPaginationSubqueries(context);
        const paginationWith = this.generateSortAndPaginationClause(context as QueryASTContext<Cypher.Node>);
        // const paginationClauses = Cypher.utils.concat(
        //     ...prePaginationSubqueries,
        //     paginationWith,
        //     ...postPaginationSubqueries
        // );

        // TODO: refactor make this an object
        const groupedByFieldsVars = this.by.map((prop) => new Cypher.NamedVariable(prop));
        const groupedNodes = Cypher.collect(
            this.createProjectionMapForEdgeWithNode(context as QueryASTContext<Cypher.Node>)
        );
        const groupedNodesVar = new Cypher.NamedVariable("groupedNodes");
        const groupingWithStatement = new Cypher.With(...groupByFields, [groupedNodes, groupedNodesVar]);

        const groupedEdgesVar = new Cypher.NamedVariable("groupedEdges");
        const groupedEdgeVar = new Cypher.Variable();
        const collectEdgesSubquery = new Cypher.Collect(
            Cypher.utils.concat(
                new Cypher.Unwind([groupedNodesVar, groupedEdgeVar]).with([
                    groupedEdgeVar.property("node"),
                    context.target,
                ]),
                // ...nodeAndEdgeSubqueries,
                ...nodeAndEdgeSubqueriesExceptGroupByField,
                paginationWith,
                new Cypher.Return(edgeProjectionMap)
            )
        );
        const groupedEdgesWithStatement = new Cypher.With(...groupedByFieldsVars, groupedNodesVar, [
            collectEdgesSubquery,
            groupedEdgesVar,
        ]);

        const valuesProjection = new Cypher.Map();
        this.by.forEach((fieldName, i) => {
            valuesProjection.set(fieldName, groupedByFieldsVars[i]!);
        });

        const groupByMapResult = new Cypher.Map({
            edges: groupedEdgesVar,
            values: valuesProjection,
        });
        // ================
        const groupedMapResult = new Cypher.Map({
            edges: Cypher.collect(edgeProjectionMap),
            values: valuesProjectionMap,
        });

        const subqueries: Cypher.Clause[] = [];
        if (this.aggregationField) {
            const aggregationContext = new QueryASTContext({ ...context, varTarget: this.resultVariable });
            const aggregationSubqueries = wrapSubqueriesInCypherCalls(
                aggregationContext,
                [this.aggregationField],
                [this.resultVariable]
            );
            groupedMapResult.set(
                "aggregate",
                Cypher.collect(this.createProjectionMapForEdgeWithNode(context as QueryASTContext<Cypher.Node>))
            );
            groupByMapResult.set("aggregate", groupedNodesVar);
            const aggregationProjection = this.aggregationField.getProjectionField(this.resultVariable);
            const groupWithAggregate = new Cypher.MapProjection(
                this.resultVariable,
                "*",
                aggregationProjection as Record<string, Cypher.Expr>
            );
            // ===================

            const groupByResultWith = new Cypher.With(...groupedByFieldsVars, [groupByMapResult, this.resultVariable]);
            // ===================
            subqueries.push(
                // new Cypher.With(...groupByFields, [groupedMapResult, this.resultVariable]),
                // ...nodeAndEdgeSubqueries,
                ...subqueriesForGroupByField,
                groupingWithStatement,
                groupedEdgesWithStatement,
                groupByResultWith,
                ...aggregationSubqueries,
                new Cypher.Return([groupWithAggregate, this.resultVariable])
            );
        } else {
            // subqueries.push(
            //     ...nodeAndEdgeSubqueries,
            //     new Cypher.Return(...groupByFields, [groupedMapResult, this.resultVariable])
            // );
            subqueries.push(
                // ...nodeAndEdgeSubqueries,
                ...subqueriesForGroupByField,
                groupingWithStatement,
                groupedEdgesWithStatement,
                new Cypher.Return([groupByMapResult, this.resultVariable])
            );
        }

        const edgeVar = new Cypher.NamedVariable("edge");
        const edgesVar = new Cypher.NamedVariable("edges");
        const unwindClause = this.getUnwindClause(context as QueryASTContext<Cypher.Node>, edgeVar, edgesVar);

        return [
            new Cypher.With("*", [
                new Cypher.Collect(
                    new Cypher.Call(Cypher.utils.concat(unwindClause, Cypher.utils.concat(...subqueries)), [
                        edgesVar,
                    ]).return(this.resultVariable)
                ),
                this.resultVariable,
            ]),
        ];
    }

    private createProjectionMapForEdgeWithNode(context: QueryASTContext<Cypher.Node>): Cypher.Map {
        return new Cypher.Map({
            node: context.target,
        });
    }

    private createProjectionMapForEdge(context: QueryASTContext<Cypher.Node>): Cypher.Map {
        const edgeProjectionMap = new Cypher.Map();
        // this.addProjectionMapForRelationshipProperties(context, edgeProjectionMap);

        edgeProjectionMap.set("node", this.createProjectionMapForNode(context));
        // edgeProjectionMap.set("properties", this.createProjectionMapForNode(context));
        return edgeProjectionMap;
    }

    private createProjectionMapForValues(context: QueryASTContext<Cypher.Node>): Cypher.Map {
        const projectionMap = this.generateProjectionMapForFields(this.valuesFields, context.target);
        if (projectionMap.size === 0) {
            projectionMap.set({});
        }
        return projectionMap;
    }

    private createProjectionMapForNode(context: QueryASTContext<Cypher.Node>): Cypher.Map {
        const projectionMap = this.generateProjectionMapForFields(this.nodeFields, context.target);
        if (projectionMap.size === 0) {
            projectionMap.set({
                __id: Cypher.elementId(context.target),
            });
        }
        return projectionMap;
    }

    /** Given a set of fields, generate a projection map.
     * @param projectionMap - If provided, the new projection fields will be added to that map, instead of creating a new one
     */
    private generateProjectionMapForFields(
        fields: Field[],
        target: Cypher.Variable,
        projectionMap?: Cypher.Map
    ): Cypher.Map {
        if (!projectionMap) {
            projectionMap = new Cypher.Map();
        }

        fields.forEach((f) => {
            const p = f.getProjectionField(target);
            if (typeof p === "string") {
                projectionMap.set(p, target.property(p));
            } else {
                //    TODO: refactor
                const isGroupingKey = this.by.includes(f.alias);
                const fieldName = f.alias;
                if (isGroupingKey && fieldName && p[fieldName]) {
                    projectionMap.set({ [fieldName]: new Cypher.NamedVariable(fieldName) });
                } else {
                    projectionMap.set(p);
                }
            }
        });

        return projectionMap;
    }

    private getUnwindClause(
        context: QueryASTContext<Cypher.Node>,
        edgeVar: Cypher.Variable,
        edgesVar: Cypher.Variable
    ): Cypher.With {
        const unwindClause = new Cypher.Unwind([edgesVar, edgeVar]).with([edgeVar.property("node"), context.target]);
        if (context.relationship) {
            unwindClause.addColumns([edgeVar.property("relationship"), context.relationship]);
        }

        return unwindClause;
    }

    private generateSortAndPaginationClause(context: QueryASTContext<Cypher.Node>): Cypher.With | undefined {
        const shouldGenerateSortWith = this.pagination || this.sortFields.length > 0;
        if (!shouldGenerateSortWith) {
            return undefined;
        }
        const paginationWith = new Cypher.With("*");
        this.addPaginationSubclauses(paginationWith);
        this.addSortSubclause(paginationWith, context);

        return paginationWith;
    }

    private addPaginationSubclauses(clause: Cypher.With): void {
        const paginationField = this.pagination && this.pagination.getPagination();
        if (paginationField?.limit) {
            clause.limit(paginationField.limit);
        }
        if (paginationField?.skip) {
            clause.skip(paginationField.skip);
        }
    }

    private addSortSubclause(clause: Cypher.With, context: QueryASTContext<Cypher.Node>): void {
        if (this.sortFields.length > 0) {
            const sortFields = this.getSortFields({
                context: context,
                nodeVar: context.target,
                edgeVar: context.relationship,
            });
            clause.orderBy(...sortFields);
        }
    }

    private getSortFields({
        context,
        nodeVar,
        edgeVar,
    }: {
        context: QueryASTContext;
        nodeVar: Cypher.Variable | Cypher.Property;
        edgeVar?: Cypher.Variable | Cypher.Property;
    }): SortField[] {
        const aliasSort = true;
        return this.sortFields.flatMap(({ node, edge }) => {
            const nodeFields = node.flatMap((s) => s.getSortFields(context, nodeVar, aliasSort));
            if (edgeVar) {
                const edgeFields = edge.flatMap((s) => s.getSortFields(context, edgeVar, aliasSort));
                return [...nodeFields, ...edgeFields];
            }
            return nodeFields;
        });
    }

    private getPreAndPostPaginationSubqueries(context: QueryASTContext): {
        prePaginationSubqueries: Cypher.Clause[];
        postPaginationSubqueries: Cypher.Clause[];
    } {
        if (!context.hasTarget()) {
            throw new Error("No parent node found!");
        }
        const sortNodeFields = this.sortFields.flatMap((sf) => sf.node);
        const sortEdgeFields = this.sortFields.flatMap((sf) => sf.edge);

        const preAndPostFields = this.getPreAndPostFields(this.nodeFields);
        const preAndPostEdgeFields = this.getPreAndPostFields(this.edgeFields);

        const preNodeSubqueries = wrapSubqueriesInCypherCalls(context, preAndPostFields.Pre, [context.target]);
        const postNodeSubqueries = wrapSubqueriesInCypherCalls(context, preAndPostFields.Post, [context.target]);

        let preEdgeSubqueries: Cypher.Clause[] = [];
        let postEdgeSubqueries: Cypher.Clause[] = [];
        let sortEdgeSubqueries: Cypher.Clause[] = [];
        if (context.relationship) {
            preEdgeSubqueries = wrapSubqueriesInCypherCalls(context, preAndPostEdgeFields.Pre, [context.relationship]);
            postEdgeSubqueries = wrapSubqueriesInCypherCalls(context, preAndPostEdgeFields.Post, [
                context.relationship,
            ]);
            sortEdgeSubqueries = wrapSubqueriesInCypherCalls(context, sortEdgeFields, [context.relationship]);
        }
        const sortSubqueries = wrapSubqueriesInCypherCalls(context, sortNodeFields, [context.target]);

        return {
            prePaginationSubqueries: [
                ...sortSubqueries,
                ...sortEdgeSubqueries,
                ...preNodeSubqueries,
                ...preEdgeSubqueries,
            ],
            postPaginationSubqueries: [...postNodeSubqueries, ...postEdgeSubqueries],
        };
    }

    private getPreAndPostFields(fields: Field[]): Record<"Pre" | "Post", Field[]> {
        return fields.reduce<Record<"Pre" | "Post", Field[]>>(
            (acc, nodeField) => {
                if (
                    nodeField instanceof OperationField &&
                    nodeField.isCypherField() &&
                    nodeField.operation instanceof CypherAttributeOperation
                ) {
                    acc.Pre.push(nodeField);
                    return acc;
                }

                acc.Post.push(nodeField);
                return acc;
            },
            { Pre: [], Post: [] }
        );
    }
}
